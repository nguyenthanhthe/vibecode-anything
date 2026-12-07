(() => {
  const sliderIds = ["ram-total", "ram-reserved", "ram-buffer", "process-size"];
  const byId = (id) => document.getElementById(id);

  function computePool(totalGb, reservedGb, bufferPct, procMb) {
    const buffer = 1 - bufferPct / 100;
    const availableGb = Math.round((totalGb - reservedGb) * buffer * 10) / 10;
    const availableMb = Math.round(availableGb * 1024);
    const maxChildren = Math.floor(availableMb / procMb);
    return {
      availableGb,
      availableMb,
      maxChildren,
      startServers: Math.floor(maxChildren * 0.25),
      minSpare: Math.floor(maxChildren * 0.25),
      maxSpare: Math.floor(maxChildren * 0.75)
    };
  }

  function renderOutputs() {
    const total = Number(byId("ram-total").value);
    const reserved = Number(byId("ram-reserved").value);
    const buffer = Number(byId("ram-buffer").value);
    const procSize = Number(byId("process-size").value);

    for (const id of sliderIds) {
      const badge = document.querySelector(`.slider-badge[data-for="${id}"]`);
      if (badge) badge.textContent = byId(id).value;
    }

    const res = computePool(total, reserved, buffer, procSize);
    if (!Number.isNaN(res.availableGb)) {
      byId("ram-available").value = String(res.availableGb);
      byId("ram-available-mb").value = String(res.availableMb);
      byId("max-children").value = String(res.maxChildren);
      byId("start-servers").value = String(res.startServers);
      byId("min-spare").value = String(res.minSpare);
      byId("max-spare").value = String(res.maxSpare);
      byId("copyPasteArea").value = [
        `pm.max_children = ${res.maxChildren}`,
        `pm.start_servers = ${res.startServers}`,
        `pm.min_spare_servers = ${res.minSpare}`,
        `pm.max_spare_servers = ${res.maxSpare}`
      ].join("\n");
    }
  }

  for (const id of sliderIds) {
    const el = byId(id);
    for (const evt of ["input", "change", "keydown", "keyup"]) {
      el.addEventListener(evt, renderOutputs);
    }
  }

  byId("buttonCopy").addEventListener("click", () => {
    const area = byId("copyPasteArea");
    const status = byId("copy-status");
    area.select();
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(area.value).catch(() => {
        try { document.execCommand("copy"); } catch { /* ignore */ }
      });
    } else {
      try { document.execCommand("copy"); } catch { /* ignore */ }
    }
    status.textContent = "copied to clipboard successfully.";
  });

  renderOutputs();
})();
