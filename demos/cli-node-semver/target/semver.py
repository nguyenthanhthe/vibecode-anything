#!/usr/bin/env python3
"""Clean zero-dependency Python rewrite of npm/node-semver CLI (7.8.6)."""

from __future__ import annotations

from dataclasses import dataclass
from functools import cmp_to_key
import re
import sys

VERSION = "7.8.6"
MAX_SAFE_INT = 9007199254740991
MAX_LENGTH = 256
RELEASE_TYPES = (
    "major",
    "premajor",
    "minor",
    "preminor",
    "patch",
    "prepatch",
    "prerelease",
)

HELP_TEXT = f"""SemVer {VERSION}

A JavaScript implementation of the https://semver.org/ specification
Copyright Isaac Z. Schlueter

Usage: semver [options] <version> [<version> [...]]
Prints valid versions sorted by SemVer precedence

Options:
-r --range <range>
        Print versions that match the specified range.

-i --increment [<level>]
        Increment a version by the specified level.  Level can
        be one of: major, minor, patch, premajor, preminor,
        prepatch, prerelease, or release.  Default level is 'patch'.
        Only one version may be specified.

--preid <identifier>
        Identifier to be used to prefix premajor, preminor,
        prepatch or prerelease version increments.

-l --loose
        Interpret versions and ranges loosely

-p --include-prerelease
        Always include prerelease versions in range matching

-c --coerce
        Coerce a string into SemVer if possible
        (does not imply --loose)

--rtl
        Coerce version strings right to left

--ltr
        Coerce version strings left to right (default)

-n <base>
        Base number to be used for the prerelease identifier.
        Can be either 0 or 1, or false to omit the number altogether.
        Defaults to 0.

Program exits successfully if any valid version satisfies
all supplied ranges, and prints all satisfying versions.

If no satisfying versions are found, then exits failure.

Versions are printed in ascending order, so supplying
multiple versions to the utility will just sort them."""

NUM_ID_STRICT = r"0|[1-9]\d*"
NUM_ID_LOOSE = r"\d+"
NON_NUM_ID = r"\d*[a-zA-Z-][a-zA-Z0-9-]*"
PRE_ID_STRICT = rf"(?:{NUM_ID_STRICT}|{NON_NUM_ID})"
PRE_ID_LOOSE = rf"(?:{NUM_ID_LOOSE}|{NON_NUM_ID})"
BUILD_ID = r"[0-9A-Za-z-]+"

FULL_STRICT_RE = re.compile(
    rf"^\s*[v=]*\s*({NUM_ID_STRICT})\.({NUM_ID_STRICT})\.({NUM_ID_STRICT})"
    rf"(?:-({PRE_ID_STRICT}(?:\.{PRE_ID_STRICT})*))?"
    rf"(?:\+({BUILD_ID}(?:\.{BUILD_ID})*))?\s*$"
)
FULL_LOOSE_RE = re.compile(
    rf"^\s*[=v\s]*({NUM_ID_LOOSE})\.({NUM_ID_LOOSE})\.({NUM_ID_LOOSE})"
    rf"(?:-?({PRE_ID_LOOSE}(?:\.{PRE_ID_LOOSE})*))?"
    rf"(?:\+({BUILD_ID}(?:\.{BUILD_ID})*))?\s*$"
)
# node-semver valid() strictly requires no leading spaces for non-loose unless clean/parse strips them
PARSE_STRICT_RE = re.compile(
    rf"^v?({NUM_ID_STRICT})\.({NUM_ID_STRICT})\.({NUM_ID_STRICT})"
    rf"(?:-({PRE_ID_STRICT}(?:\.{PRE_ID_STRICT})*))?"
    rf"(?:\+({BUILD_ID}(?:\.{BUILD_ID})*))?$"
)
NUMERIC_RE = re.compile(r"^\d+$")
VALID_PREID_STRICT = re.compile(rf"^{PRE_ID_STRICT}(?:\.{PRE_ID_STRICT})*$")
VALID_PREID_LOOSE = re.compile(rf"^{PRE_ID_LOOSE}(?:\.{PRE_ID_LOOSE})*$")

COERCE_RE = re.compile(r"(^|[^\d])(\d{1,16})(?:\.(\d{1,16}))?(?:\.(\d{1,16}))?(?:$|[^\d])")
COERCE_RTL_RE = re.compile(r"(^|[^\d])(\d{1,16})(?:\.(\d{1,16}))?(?:\.(\d{1,16}))?(?:$|[^\d])")


@dataclass
class SemVer:
    major: int
    minor: int
    patch: int
    prerelease: list[int | str]
    build: list[str]

    @property
    def version(self) -> str:
        base = f"{self.major}.{self.minor}.{self.patch}"
        if self.prerelease:
            base += "-" + ".".join(str(x) for x in self.prerelease)
        return base


def parse_semver(raw: object, loose: bool = False) -> SemVer | None:
    if not isinstance(raw, str) or len(raw) > MAX_LENGTH:
        return None
    s = raw.strip()
    if loose:
        m = FULL_LOOSE_RE.match(s)
    else:
        m = FULL_STRICT_RE.match(s)
        if m and not PARSE_STRICT_RE.match(s):
            # Strict parse in node-semver allows leading = and v on trimmed strings via FULL_PLAIN?
            # Actually node-semver SemVer constructor uses FULL: ^\s*[v=]*\s*...
            pass
    if not m:
        return None
    major, minor, patch = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if major > MAX_SAFE_INT or minor > MAX_SAFE_INT or patch > MAX_SAFE_INT:
        return None
    pre: list[int | str] = []
    if m.group(4):
        for part in m.group(4).split("."):
            if NUMERIC_RE.match(part):
                pre.append(int(part))
            else:
                pre.append(part)
    build = m.group(5).split(".") if m.group(5) else []
    return SemVer(major, minor, patch, pre, build)


def compare_identifiers(a: int | str, b: int | str) -> int:
    a_num = isinstance(a, int)
    b_num = isinstance(b, int)
    if a == b:
        return 0
    if a_num and not b_num:
        return -1
    if b_num and not a_num:
        return 1
    return -1 if a < b else 1  # type: ignore[operator]


def compare_main(a: SemVer, b: SemVer) -> int:
    for x, y in ((a.major, b.major), (a.minor, b.minor), (a.patch, b.patch)):
        if x != y:
            return -1 if x < y else 1
    return 0


def compare_pre(a: SemVer, b: SemVer) -> int:
    if a.prerelease and not b.prerelease:
        return -1
    if not a.prerelease and b.prerelease:
        return 1
    if not a.prerelease and not b.prerelease:
        return 0
    for x, y in zip(a.prerelease, b.prerelease):
        c = compare_identifiers(x, y)
        if c != 0:
            return c
    if len(a.prerelease) == len(b.prerelease):
        return 0
    return -1 if len(a.prerelease) < len(b.prerelease) else 1


def compare_sv(a: SemVer, b: SemVer) -> int:
    c = compare_main(a, b)
    return c if c != 0 else compare_pre(a, b)


def coerce_version(raw: object, rtl: bool = False) -> SemVer | None:
    if not isinstance(raw, str):
        return None
    if len(raw) > MAX_LENGTH:
        return None
    if not rtl:
        m = COERCE_RE.search(raw)
        if not m:
            return None
        major = int(m.group(2))
        minor = int(m.group(3) or "0")
        patch = int(m.group(4) or "0")
        return SemVer(major, minor, patch, [], [])
    # Right-to-left: advance past the end of each matched version tuple
    last_match = None
    pos = 0
    while pos < len(raw):
        m = COERCE_RTL_RE.search(raw, pos)
        if not m:
            break
        last_match = m
        end_digits = m.end(4) if m.group(4) is not None else (m.end(3) if m.group(3) is not None else m.end(2))
        pos = max(pos + 1, end_digits)
    if not last_match:
        return None
    major = int(last_match.group(2))
    minor = int(last_match.group(3) or "0")
    patch = int(last_match.group(4) or "0")
    return SemVer(major, minor, patch, [], [])


def inc_semver(
    sv: SemVer,
    release: str,
    loose: bool = False,
    identifier: str | None = None,
    identifier_base: str | bool | None = None,
) -> str | None:
    major, minor, patch = sv.major, sv.minor, sv.patch
    pre = list(sv.prerelease)

    if release.startswith("pre"):
        if not identifier and identifier_base is False:
            return None
        if identifier:
            check_re = VALID_PREID_LOOSE if loose else VALID_PREID_STRICT
            if not check_re.match(identifier):
                return None

    def make_base() -> list[int | str]:
        if identifier_base is False:
            return []
        if identifier_base in (None, "0", 0):
            return [0]
        if identifier_base in ("1", 1):
            return [1]
        try:
            return [int(identifier_base)]  # type: ignore[arg-type]
        except ValueError:
            return [0]

    if release == "premajor":
        major += 1
        minor = 0
        patch = 0
        pre = ([identifier] if identifier else []) + make_base()
    elif release == "preminor":
        minor += 1
        patch = 0
        pre = ([identifier] if identifier else []) + make_base()
    elif release == "prepatch":
        patch += 1
        pre = ([identifier] if identifier else []) + make_base()
    elif release == "prerelease":
        if not pre:
            patch += 1
            pre = ([identifier] if identifier else []) + make_base()
        else:
            if identifier is not None:
                if pre[0] != identifier:
                    pre = [identifier] + make_base()
                elif len(pre) == 1:
                    if identifier_base is False:
                        pre = [identifier]
                    else:
                        pre = [identifier] + make_base()
                else:
                    bumped = False
                    for idx in range(len(pre) - 1, -1, -1):
                        if isinstance(pre[idx], int):
                            pre[idx] = pre[idx] + 1  # type: ignore[operator]
                            bumped = True
                            break
                    if not bumped:
                        pre = [identifier] + make_base()
            else:
                bumped = False
                for idx in range(len(pre) - 1, -1, -1):
                    if isinstance(pre[idx], int):
                        pre[idx] = pre[idx] + 1  # type: ignore[operator]
                        bumped = True
                        break
                if not bumped:
                    pre.append(0 if identifier_base in (None, "0", 0, False) else int(identifier_base))
    elif release == "release":
        if not pre:
            return None
        pre = []
    elif release == "major":
        if minor != 0 or patch != 0 or not pre:
            major += 1
        minor = 0
        patch = 0
        pre = []
    elif release == "minor":
        if patch != 0 or not pre:
            minor += 1
        patch = 0
        pre = []
    elif release == "patch":
        if not pre:
            patch += 1
        pre = []
    else:
        return None

    # Normalize dotted preid strings into separate prerelease components
    norm_pre: list[int | str] = []
    for item in pre:
        if isinstance(item, str) and "." in item:
            for part in item.split("."):
                norm_pre.append(int(part) if NUMERIC_RE.match(part) else part)
        else:
            norm_pre.append(item)

    return SemVer(major, minor, patch, norm_pre, []).version


# --- Range parsing & matching ---
X_CHARS = {"x", "X", "*"}

def is_x(part: str | None) -> bool:
    return part is None or part == "" or part in X_CHARS


PARTIAL_RE = re.compile(
    r"^[v=\s]*(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:\.(\d+|x|X|\*)(?:-?([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?)?)?$"
)
HYPHEN_RE = re.compile(r"^\s*([^\s]+)\s+-\s+([^\s]+)\s*$")
COMP_RE = re.compile(r"^(<=|>=|<|>|=)?\s*(.*)$")


@dataclass
class Comparator:
    op: str  # "", "<", "<=", ">", ">=" (or "ANY")
    sv: SemVer | None


def _parse_pre(pre_str: str | None) -> list[int | str]:
    if not pre_str:
        return []
    return [int(p) if NUMERIC_RE.match(p) else p for p in pre_str.split(".")]


def expand_token(tok: str, loose: bool) -> list[Comparator] | None:
    tok = tok.strip()
    if not tok or tok in ("*", "x", "X"):
        return [Comparator("ANY", None)]

    # Tilde ~
    if tok.startswith("~>"):
        tok = "~" + tok[2:]
    if tok.startswith("~"):
        body = tok[1:].strip()
        m = PARTIAL_RE.match(body)
        if not m:
            return None
        M, mn, p, pr = m.group(1), m.group(2), m.group(3), m.group(4)
        if is_x(M):
            return [Comparator("ANY", None)]
        Mi = int(M)
        if is_x(mn):
            return [Comparator(">=", SemVer(Mi, 0, 0, [], [])), Comparator("<", SemVer(Mi + 1, 0, 0, [0], []))]
        mni = int(mn)
        if is_x(p):
            return [Comparator(">=", SemVer(Mi, mni, 0, [], [])), Comparator("<", SemVer(Mi, mni + 1, 0, [0], []))]
        pi = int(p)
        return [
            Comparator(">=", SemVer(Mi, mni, pi, _parse_pre(pr), [])),
            Comparator("<", SemVer(Mi, mni + 1, 0, [0], [])),
        ]

    # Caret ^
    if tok.startswith("^"):
        body = tok[1:].strip()
        m = PARTIAL_RE.match(body)
        if not m:
            return None
        M, mn, p, pr = m.group(1), m.group(2), m.group(3), m.group(4)
        if is_x(M):
            return [Comparator("ANY", None)]
        Mi = int(M)
        if is_x(mn):
            return [Comparator(">=", SemVer(Mi, 0, 0, [], [])), Comparator("<", SemVer(Mi + 1, 0, 0, [0], []))]
        mni = int(mn)
        if is_x(p):
            upper = SemVer(Mi, mni + 1, 0, [0], []) if Mi == 0 else SemVer(Mi + 1, 0, 0, [0], [])
            return [Comparator(">=", SemVer(Mi, mni, 0, [], [])), Comparator("<", upper)]
        pi = int(p)
        lo = SemVer(Mi, mni, pi, _parse_pre(pr), [])
        if Mi > 0:
            hi = SemVer(Mi + 1, 0, 0, [0], [])
        elif mni > 0:
            hi = SemVer(0, mni + 1, 0, [0], [])
        else:
            hi = SemVer(0, 0, pi + 1, [0], [])
        return [Comparator(">=", lo), Comparator("<", hi)]

    # Standard comparator / X-range
    cm = COMP_RE.match(tok)
    if not cm:
        return None
    op = cm.group(1) or ""
    body = cm.group(2).strip()
    if op == "=":
        op = ""
    pm = PARTIAL_RE.match(body)
    if not pm:
        sv = parse_semver(body, loose)
        if not sv:
            return None
        return [Comparator(op, sv)]
    M, mn, p, pr = pm.group(1), pm.group(2), pm.group(3), pm.group(4)
    xM, xmn, xp = is_x(M), is_x(mn), is_x(p)
    if xM:
        if op in (">", "<"):
            return [Comparator("<", SemVer(0, 0, 0, [0], []))]
        return [Comparator("ANY", None)]
    Mi = int(M)
    if xmn:
        if op == "":
            return [Comparator(">=", SemVer(Mi, 0, 0, [], [])), Comparator("<", SemVer(Mi + 1, 0, 0, [0], []))]
        if op == ">":
            return [Comparator(">=", SemVer(Mi + 1, 0, 0, [], []))]
        if op == "<=":
            return [Comparator("<", SemVer(Mi + 1, 0, 0, [0], []))]
        if op == "<":
            return [Comparator("<", SemVer(Mi, 0, 0, [0], []))]
        return [Comparator(">=", SemVer(Mi, 0, 0, [], []))]
    mni = int(mn)
    if xp:
        if op == "":
            return [Comparator(">=", SemVer(Mi, mni, 0, [], [])), Comparator("<", SemVer(Mi, mni + 1, 0, [0], []))]
        if op == ">":
            return [Comparator(">=", SemVer(Mi, mni + 1, 0, [], []))]
        if op == "<=":
            return [Comparator("<", SemVer(Mi, mni + 1, 0, [0], []))]
        if op == "<":
            return [Comparator("<", SemVer(Mi, mni, 0, [0], []))]
        return [Comparator(">=", SemVer(Mi, mni, 0, [], []))]
    sv = parse_semver(body, loose)
    if not sv:
        sv = SemVer(Mi, mni, int(p), _parse_pre(pr), [])
    return [Comparator(op, sv)]


def parse_range_clause(clause: str, loose: bool) -> list[Comparator] | None:
    c = clause.strip()
    if not c:
        return [Comparator("ANY", None)]
    # Normalize spaces after operators
    c = re.sub(r"([<>]=?|[=~^])\s+", r"\1", c)
    # Hyphen range
    hm = HYPHEN_RE.match(c)
    if hm:
        lo_raw, hi_raw = hm.group(1), hm.group(2)
        lo_m = PARTIAL_RE.match(lo_raw)
        hi_m = PARTIAL_RE.match(hi_raw)
        if not lo_m or not hi_m:
            return None
        comps: list[Comparator] = []
        if not is_x(lo_m.group(1)):
            comps.append(
                Comparator(
                    ">=",
                    SemVer(
                        int(lo_m.group(1)),
                        0 if is_x(lo_m.group(2)) else int(lo_m.group(2)),
                        0 if is_x(lo_m.group(3)) else int(lo_m.group(3)),
                        _parse_pre(lo_m.group(4)),
                        [],
                    ),
                )
            )
        if not is_x(hi_m.group(1)):
            hM = int(hi_m.group(1))
            if is_x(hi_m.group(2)):
                comps.append(Comparator("<", SemVer(hM + 1, 0, 0, [0], [])))
            elif is_x(hi_m.group(3)):
                comps.append(Comparator("<", SemVer(hM, int(hi_m.group(2)) + 1, 0, [0], [])))
            else:
                comps.append(
                    Comparator(
                        "<=",
                        SemVer(hM, int(hi_m.group(2)), int(hi_m.group(3)), _parse_pre(hi_m.group(4)), []),
                    )
                )
        return comps or [Comparator("ANY", None)]

    out: list[Comparator] = []
    for tok in c.split():
        expanded = expand_token(tok, loose)
        if expanded is None:
            return None
        out.extend(expanded)
    return out


def test_comparator(sv: SemVer, comp: Comparator) -> bool:
    if comp.op == "ANY" or comp.sv is None:
        return True
    c = compare_sv(sv, comp.sv)
    if comp.op == "":
        return c == 0
    if comp.op == "<":
        return c < 0
    if comp.op == "<=":
        return c <= 0
    if comp.op == ">":
        return c > 0
    if comp.op == ">=":
        return c >= 0
    return False


def satisfies(sv: SemVer, range_str: str | None, loose: bool, include_pre: bool) -> bool:
    if not isinstance(range_str, str):
        return False
    clauses = range_str.split("||")
    parsed_sets: list[list[Comparator]] = []
    for clause in clauses:
        ps = parse_range_clause(clause, loose)
        if ps is not None:
            parsed_sets.append(ps)
    if not parsed_sets:
        return False

    for cset in parsed_sets:
        if not all(test_comparator(sv, c) for c in cset):
            continue
        if sv.prerelease and not include_pre:
            allowed = False
            for c in cset:
                if c.sv and c.sv.prerelease:
                    if (c.sv.major, c.sv.minor, c.sv.patch) == (sv.major, sv.minor, sv.patch):
                        allowed = True
                        break
            if not allowed:
                continue
        return True
    return False


def main() -> int:
    argv = list(sys.argv[1:])
    if not argv:
        print(HELP_TEXT)
        return 0

    versions: list[str | None] = []
    ranges: list[str | None] = []
    inc: dict[str, object] | None = None
    loose = False
    include_pre = False
    coerce = False
    rtl = False
    identifier: str | None = None
    identifier_base: str | bool | None = None
    reverse = False

    def shift() -> str | None:
        return argv.pop(0) if argv else None

    while argv:
        a = argv.pop(0)
        eq = a.find("=")
        if eq != -1:
            argv.insert(0, a[eq + 1 :])
            a = a[:eq]

        if a in ("-rv", "-rev", "--rev", "--reverse"):
            reverse = True
        elif a in ("-l", "--loose"):
            loose = True
        elif a in ("-p", "--include-prerelease"):
            include_pre = True
        elif a in ("-v", "--version"):
            versions.append(shift())
        elif a in ("-i", "--inc", "--increment"):
            nxt = argv[0] if argv else None
            if nxt in RELEASE_TYPES or nxt == "release":
                inc = {"value": shift(), "maybeErrantValue": None, "option": a}
            else:
                inc = {"value": "patch", "maybeErrantValue": nxt, "option": a}
        elif a == "--preid":
            identifier = shift()
        elif a in ("-r", "--range"):
            ranges.append(shift())
        elif a == "-n":
            val = shift()
            identifier_base = False if val == "false" else val
        elif a in ("-c", "--coerce"):
            coerce = True
        elif a == "--rtl":
            rtl = True
        elif a == "--ltr":
            rtl = False
        elif a in ("-h", "--help", "-?"):
            print(HELP_TEXT)
            return 0
        else:
            versions.append(a)

    if inc is not None:
        maybe = inc["maybeErrantValue"]
        if maybe in versions and parse_semver(maybe, loose) is None:
            print(
                f"Invalid value for {inc['option']}; defaulting to 'patch'. "
                "This may become a failure in future major versions.",
                file=sys.stderr,
            )

    parsed_versions: list[SemVer] = []
    for raw in versions:
        candidate = raw
        if coerce:
            coerced = coerce_version(raw, rtl)
            if coerced is not None:
                candidate = coerced.version
        sv = parse_semver(candidate, loose)
        if sv is not None:
            parsed_versions.append(sv)

    if not parsed_versions:
        return 1

    if inc is not None and (len(parsed_versions) != 1 or len(ranges) > 0):
        print("--inc can only be used on a single version with no range", file=sys.stderr)
        return 1

    for r in ranges:
        parsed_versions = [sv for sv in parsed_versions if satisfies(sv, r, loose, include_pre)]
        if not parsed_versions:
            return 1

    cmp_fn = (lambda a, b: compare_sv(b, a)) if reverse else compare_sv
    parsed_versions.sort(key=cmp_to_key(cmp_fn))

    for sv in parsed_versions:
        if inc is not None:
            out = inc_semver(sv, str(inc["value"]), loose, identifier, identifier_base)
            print("null" if out is None else out)
        else:
            print(sv.version)
    return 0


if __name__ == "__main__":
    sys.exit(main())
