# Failure Propagation Simulator

A small browser tool for sketching out a system's services and dependencies, then killing a node to see how the failure spreads.

It's static HTML and JavaScript. No backend, no build step.

## What it does

You add nodes that represent the pieces of a system — services, APIs, databases, caches, queues, load balancers, external dependencies — and draw edges between them to show who calls who. Then you pick a node and kill it.

Whatever depends on the dead node is affected based on whether the dependency was marked **critical** or **optional**:

- **Critical** means the caller can't function without the callee. If the callee dies, the caller fails too.
- **Optional** means the caller can survive, but slowly. The callee's failure adds a timeout penalty to the caller's latency.

Degradation also propagates. If A calls B and B is slow, A becomes slow. The simulator shows this with a color change on each node, an animated edge as the failure travels, and a running tally of healthy / degraded / failed nodes in the right panel.

The p99 latency in the corner is the worst latency across any non-failed node — useful for seeing how a single outage drags the whole system down.

## How to use it

1. Open `index.html` in a browser (or visit the deployed site).
2. The app starts with a sample topology so you have something to look at. Click **Clear** if you'd rather start fresh.
3. Pick a node type from the left sidebar (Service is selected by default).
4. Click anywhere on the canvas to drop a node.
5. To connect two nodes, hold Shift and click the caller, then the callee. Or flip the "Connect mode" toggle in the sidebar and just click two nodes in sequence.
6. Select a node and press **K** to kill it. Press **R** to heal everything.
7. The event log on the right shows what happened, in order.

Edges default to critical. You can change a single edge by clicking it and toggling **Critical dependency** in the right sidebar.

### Keyboard shortcuts

| Key       | Action              |
|-----------|---------------------|
| `K`       | Kill selected node  |
| `R`       | Heal all            |
| `Delete`  | Remove selected     |
| `Esc`     | Cancel pending edge |

### Saving your topology

- **Save** writes to your browser's localStorage.
- **Load** restores the last save.
- **Export** downloads a JSON file you can commit, share, or hand-edit.
- **Import** loads a JSON file from disk.

The format is small enough to read:

```json
{
  "nodes": [
    { "id": "n1", "kind": "service", "label": "Users", "baseLatency": 30, "position": { "x": 460, "y": 200 } }
  ],
  "edges": [
    { "source": "n1", "target": "n2", "critical": true }
  ]
}
```

Node kinds: `service`, `api`, `database`, `cache`, `queue`, `lb`, `external`.

## Run it locally

```
open index.html
```

That's enough. The only external dependency is Cytoscape.js, loaded from a CDN.

If you'd rather use a local server (some browsers restrict `file://`):

```
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Deploy to Vercel

This is a static site, so there's no build to configure.

1. Push this repo to GitHub.
2. In Vercel, click **Add New → Project** and import the repo.
3. Leave the framework preset as **Other**. Root directory: the repo root. No build command, no output directory override.
4. Deploy.

The `vercel.json` in the repo handles the rest.

## License

MIT
