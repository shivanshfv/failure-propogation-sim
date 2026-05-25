(() => {
  "use strict";

  const NODE_TYPES = {
    service:  { label: "Service",       color: "#58a6ff", latency: 30  },
    api:      { label: "API",           color: "#a371f7", latency: 20  },
    database: { label: "Database",      color: "#f0883e", latency: 15  },
    cache:    { label: "Cache",         color: "#56d4dd", latency: 2   },
    queue:    { label: "Queue",         color: "#d29922", latency: 10  },
    lb:       { label: "Load Balancer", color: "#7ee787", latency: 1   },
    external: { label: "External",      color: "#8b949e", latency: 50  },
  };

  const CASCADE_DELAY_MS = 700;
  const FAILED_TIMEOUT_PENALTY = 5;

  let nodeCounter = 0;
  let selectedType = "service";
  let pendingEdgeSource = null;
  let edgeModeOn = false;
  let criticalEdges = true;
  const cascadeTimers = new Set();

  const cy = cytoscape({
    container: document.getElementById("cy"),
    minZoom: 0.3,
    maxZoom: 2.5,
    wheelSensitivity: 0.2,
    style: [
      {
        selector: "node",
        style: {
          "background-color": "data(color)",
          "label": "data(label)",
          "color": "#e6edf3",
          "font-family": "-apple-system, BlinkMacSystemFont, sans-serif",
          "font-size": "11px",
          "font-weight": 600,
          "text-valign": "bottom",
          "text-margin-y": 6,
          "text-outline-color": "#0e1116",
          "text-outline-width": 2,
          "width": 38,
          "height": 38,
          "border-width": 2,
          "border-color": "#2a313c",
          "transition-property": "background-color, border-color, border-width, opacity",
          "transition-duration": "200ms",
        },
      },
      { selector: "node[health='degraded']", style: { "border-color": "#d29922", "border-width": 4 } },
      { selector: "node[health='failed']",   style: { "border-color": "#f85149", "border-width": 4, "background-blacken": -0.4 } },
      { selector: "node:selected", style: { "border-color": "#58a6ff", "border-width": 4 } },
      {
        selector: "edge",
        style: {
          "curve-style": "bezier",
          "target-arrow-shape": "triangle",
          "width": 2,
          "line-color": "#3a4250",
          "target-arrow-color": "#3a4250",
          "opacity": 0.9,
        },
      },
      { selector: "edge[critical='true']", style: { "line-color": "#6e7681", "target-arrow-color": "#6e7681", "width": 2.5 } },
      { selector: "edge[critical='false']", style: { "line-style": "dashed", "line-color": "#4a5260", "target-arrow-color": "#4a5260" } },
      { selector: "edge.propagating", style: { "line-color": "#f85149", "target-arrow-color": "#f85149", "width": 3.5 } },
      { selector: "edge.degrading",   style: { "line-color": "#d29922", "target-arrow-color": "#d29922", "width": 3 } },
      { selector: "edge:selected", style: { "line-color": "#58a6ff", "target-arrow-color": "#58a6ff", "width": 3.5 } },
    ],
    layout: { name: "preset" },
  });

  function nextId() { nodeCounter += 1; return `n${nodeCounter}`; }

  function addNode(type, position, label) {
    const t = NODE_TYPES[type] || NODE_TYPES.service;
    const id = nextId();
    cy.add({
      group: "nodes",
      data: {
        id,
        kind: type,
        color: t.color,
        label: label || `${t.label} ${id.slice(1)}`,
        health: "healthy",
        baseLatency: t.latency,
        currentLatency: t.latency,
      },
      position,
    });
    refreshStats();
    return id;
  }

  function addEdge(source, target, critical) {
    if (source === target) return null;
    const existing = cy.edges(`[source='${source}'][target='${target}']`);
    if (existing.length) return existing[0].id();
    const id = `e${source}_${target}`;
    cy.add({ group: "edges", data: { id, source, target, critical: String(!!critical) } });
    return id;
  }

  function clearGraph() {
    cancelCascade();
    cy.elements().remove();
    nodeCounter = 0;
    pendingEdgeSource = null;
    document.querySelectorAll(".palette-btn.active").forEach(b => b.classList.remove("active"));
    refreshStats();
    renderSelected(null);
    document.getElementById("event-log").innerHTML = "";
  }

  function cancelCascade() {
    cascadeTimers.forEach(t => clearTimeout(t));
    cascadeTimers.clear();
    cy.edges().removeClass("propagating degrading");
  }

  function recomputeLatency(node) {
    const callees = node.outgoers("node");
    if (callees.length === 0) {
      node.data("currentLatency", node.data("baseLatency"));
      return;
    }
    let extra = 0;
    callees.forEach(c => {
      const health = c.data("health");
      const lat = c.data("currentLatency") || c.data("baseLatency");
      if (health === "failed") extra = Math.max(extra, c.data("baseLatency") * FAILED_TIMEOUT_PENALTY);
      else if (health === "degraded") extra = Math.max(extra, lat);
      else extra = Math.max(extra, lat);
    });
    node.data("currentLatency", node.data("baseLatency") + extra);
  }

  function logEvent(kind, message) {
    const ul = document.getElementById("event-log");
    const li = document.createElement("li");
    li.className = kind;
    const t = new Date();
    const stamp = `${t.getHours().toString().padStart(2,"0")}:${t.getMinutes().toString().padStart(2,"0")}:${t.getSeconds().toString().padStart(2,"0")}`;
    li.innerHTML = `<time>${stamp}</time>${message}`;
    ul.insertBefore(li, ul.firstChild);
    while (ul.children.length > 60) ul.removeChild(ul.lastChild);
  }

  function setHealth(node, newHealth, reason) {
    const prev = node.data("health");
    if (prev === newHealth) return;
    if (prev === "failed" && newHealth === "degraded") return; // failed dominates degraded
    node.data("health", newHealth);
    if (newHealth === "failed") logEvent("fail", `${node.data("label")} failed${reason ? " — " + reason : ""}`);
    else if (newHealth === "degraded") logEvent("degrade", `${node.data("label")} degraded${reason ? " — " + reason : ""}`);
    else logEvent("heal", `${node.data("label")} recovered`);
  }

  function propagateFrom(node, depth) {
    if (depth > 50) return; // safety
    const callers = node.incomers("edge"); // edges from callers to this node
    callers.forEach(edge => {
      const caller = edge.source();
      const isCritical = edge.data("critical") === "true";
      const calleeFailed = node.data("health") === "failed";
      const calleeDegraded = node.data("health") === "degraded";
      const animateClass = isCritical && calleeFailed ? "propagating" : "degrading";

      edge.addClass(animateClass);
      const timer = setTimeout(() => {
        edge.removeClass(animateClass);

        if (calleeFailed && isCritical) {
          if (caller.data("health") !== "failed") {
            setHealth(caller, "failed", `critical dep ${node.data("label")} down`);
            recomputeLatency(caller);
            refreshStats();
            propagateFrom(caller, depth + 1);
          }
        } else {
          // optional dep failed, or callee degraded — caller degrades
          if (caller.data("health") === "healthy") {
            setHealth(caller, "degraded", `dep ${node.data("label")} ${calleeFailed ? "down" : "slow"}`);
          }
          recomputeLatency(caller);
          refreshStats();
          if (caller.data("health") === "degraded") propagateFrom(caller, depth + 1);
        }
      }, CASCADE_DELAY_MS);
      cascadeTimers.add(timer);
    });
  }

  function killNode(node) {
    setHealth(node, "failed", "manually killed");
    recomputeLatency(node);
    refreshStats();
    propagateFrom(node, 0);
  }

  function healAll() {
    cancelCascade();
    cy.nodes().forEach(n => {
      n.data("health", "healthy");
      n.data("currentLatency", n.data("baseLatency"));
    });
    logEvent("heal", "all nodes healed");
    refreshStats();
  }

  function refreshStats() {
    let h = 0, d = 0, f = 0, maxLat = 0;
    cy.nodes().forEach(n => {
      const hs = n.data("health");
      if (hs === "healthy") h++;
      else if (hs === "degraded") d++;
      else if (hs === "failed") f++;
      const lat = n.data("currentLatency") || 0;
      if (hs !== "failed" && lat > maxLat) maxLat = lat;
    });
    document.getElementById("stat-healthy").textContent = h;
    document.getElementById("stat-degraded").textContent = d;
    document.getElementById("stat-failed").textContent = f;
    const total = h + d + f;
    document.getElementById("stat-latency").textContent = total === 0 ? "— ms" : `${Math.round(maxLat)} ms`;
  }

  document.querySelectorAll(".palette-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".palette-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      selectedType = btn.dataset.type;
    });
  });
  document.querySelector('.palette-btn[data-type="service"]').classList.add("active");

  document.getElementById("edge-mode").addEventListener("change", e => {
    edgeModeOn = e.target.checked;
    pendingEdgeSource = null;
  });
  document.getElementById("critical-edges").addEventListener("change", e => {
    criticalEdges = e.target.checked;
  });

  cy.on("tap", evt => {
    if (evt.target !== cy) return; // background only
    if (edgeModeOn) { pendingEdgeSource = null; return; }
    addNode(selectedType, evt.position);
  });

  cy.on("tap", "node", evt => {
    const node = evt.target;
    if (edgeModeOn || evt.originalEvent.shiftKey) {
      if (!pendingEdgeSource) {
        pendingEdgeSource = node.id();
        node.flashClass && node.flashClass("selected", 200);
      } else if (pendingEdgeSource !== node.id()) {
        addEdge(pendingEdgeSource, node.id(), criticalEdges);
        pendingEdgeSource = null;
      } else {
        pendingEdgeSource = null;
      }
      return;
    }
    renderSelected(node);
  });

  cy.on("tap", "edge", evt => renderSelected(evt.target));
  cy.on("unselect", () => renderSelected(null));

  function renderSelected(el) {
    const info = document.getElementById("selected-info");
    const actions = document.getElementById("selected-actions");
    const edgeActions = document.getElementById("edge-actions");

    if (!el) {
      info.textContent = "Nothing selected";
      info.classList.add("empty");
      actions.hidden = true;
      return;
    }

    info.classList.remove("empty");
    actions.hidden = false;

    if (el.isNode()) {
      edgeActions.hidden = true;
      info.innerHTML = `
        <div><strong>${el.data("label")}</strong></div>
        <div style="color:var(--muted);font-size:12px;margin-top:2px;">
          ${NODE_TYPES[el.data("kind")]?.label || el.data("kind")} &middot; ${el.data("health")} &middot; ${Math.round(el.data("currentLatency"))} ms
        </div>`;
      document.getElementById("node-label").value = el.data("label");
      document.getElementById("node-latency").value = el.data("baseLatency");

      document.getElementById("node-label").oninput = e => el.data("label", e.target.value);
      document.getElementById("node-latency").oninput = e => {
        const v = parseInt(e.target.value, 10);
        if (!Number.isNaN(v) && v >= 0) {
          el.data("baseLatency", v);
          recomputeLatency(el);
          refreshStats();
        }
      };
      document.getElementById("btn-kill").onclick = () => killNode(el);
      document.getElementById("btn-delete").onclick = () => { el.remove(); refreshStats(); renderSelected(null); };
    } else {
      // edge
      const src = cy.getElementById(el.data("source"));
      const tgt = cy.getElementById(el.data("target"));
      info.innerHTML = `
        <div><strong>${src.data("label")}</strong> &rarr; <strong>${tgt.data("label")}</strong></div>
        <div style="color:var(--muted);font-size:12px;margin-top:2px;">
          ${el.data("critical") === "true" ? "Critical" : "Optional"} dependency
        </div>`;
      document.getElementById("node-label").value = "";
      document.getElementById("node-latency").value = "";
      edgeActions.hidden = false;
      document.getElementById("edge-critical").checked = el.data("critical") === "true";
      document.getElementById("edge-critical").onchange = e => el.data("critical", String(e.target.checked));
      document.getElementById("btn-delete-edge").onclick = () => { el.remove(); renderSelected(null); };
    }
  }

  document.addEventListener("keydown", e => {
    const tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    const sel = cy.$(":selected")[0];
    if (e.key === "k" || e.key === "K") {
      if (sel && sel.isNode()) killNode(sel);
    } else if (e.key === "r" || e.key === "R") {
      healAll();
    } else if (e.key === "Backspace" || e.key === "Delete") {
      if (sel) { sel.remove(); refreshStats(); renderSelected(null); }
    } else if (e.key === "Escape") {
      pendingEdgeSource = null;
    }
  });

  document.getElementById("btn-reset").onclick = healAll;
  document.getElementById("btn-clear").onclick = () => { if (confirm("Remove all nodes?")) clearGraph(); };
  document.getElementById("btn-sample").onclick = loadSample;

  document.getElementById("btn-save").onclick = () => {
    localStorage.setItem("fps_topology", JSON.stringify(serialize()));
    logEvent("heal", "topology saved to localStorage");
  };
  document.getElementById("btn-load").onclick = () => {
    const raw = localStorage.getItem("fps_topology");
    if (!raw) return alert("No saved topology found.");
    deserialize(JSON.parse(raw));
  };
  document.getElementById("btn-export").onclick = () => {
    const blob = new Blob([JSON.stringify(serialize(), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = "topology.json"; a.click();
    URL.revokeObjectURL(url);
  };
  document.getElementById("btn-import").onclick = () => document.getElementById("file-input").click();
  document.getElementById("file-input").addEventListener("change", async e => {
    const file = e.target.files[0]; if (!file) return;
    try { deserialize(JSON.parse(await file.text())); }
    catch (err) { alert("Could not parse file: " + err.message); }
    e.target.value = "";
  });

  function serialize() {
    return {
      nodes: cy.nodes().map(n => ({
        id: n.id(), kind: n.data("kind"), label: n.data("label"),
        baseLatency: n.data("baseLatency"),
        position: n.position(),
      })),
      edges: cy.edges().map(e => ({ source: e.data("source"), target: e.data("target"), critical: e.data("critical") === "true" })),
    };
  }

  function deserialize(data) {
    clearGraph();
    let maxN = 0;
    (data.nodes || []).forEach(n => {
      const t = NODE_TYPES[n.kind] || NODE_TYPES.service;
      cy.add({
        group: "nodes",
        data: {
          id: n.id, kind: n.kind, color: t.color, label: n.label,
          health: "healthy", baseLatency: n.baseLatency,
          currentLatency: n.baseLatency,
        },
        position: n.position,
      });
      const num = parseInt(String(n.id).replace(/^n/, ""), 10);
      if (!Number.isNaN(num) && num > maxN) maxN = num;
    });
    nodeCounter = maxN;
    (data.edges || []).forEach(e => addEdge(e.source, e.target, !!e.critical));
    refreshStats();
  }

  function loadSample() {
    clearGraph();
    const mk = (kind, label, x, y) => {
      const id = addNode(kind, { x, y }, label);
      return id;
    };
    const lb = mk("lb", "Edge LB", 100, 200);
    const api = mk("api", "Public API", 280, 200);
    const auth = mk("service", "Auth", 460, 80);
    const users = mk("service", "Users", 460, 200);
    const feed = mk("service", "Feed", 460, 320);
    const cache = mk("cache", "Redis", 640, 200);
    const db = mk("database", "Postgres", 820, 200);
    const queue = mk("queue", "Kafka", 640, 380);
    const search = mk("service", "Search", 820, 380);
    const ext = mk("external", "Stripe", 280, 380);

    addEdge(lb, api, true);
    addEdge(api, auth, true);
    addEdge(api, users, true);
    addEdge(api, feed, true);
    addEdge(api, ext, false);
    addEdge(users, cache, false);
    addEdge(users, db, true);
    addEdge(feed, cache, false);
    addEdge(feed, db, true);
    addEdge(feed, queue, false);
    addEdge(queue, search, true);
    addEdge(auth, db, true);
    refreshStats();
    logEvent("heal", "sample topology loaded");
  }

  loadSample();
})();
