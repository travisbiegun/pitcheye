# PitchEye for Grok Build

The repository IS the plugin. Grok Build reads the root manifests directly:

| File | Purpose |
| --- | --- |
| `.grok-plugin/plugin.json` | plugin identity (name, version 0.3.0, author, license) |
| `.mcp.json` | starts `npx -y @pitcheye/mcp` over stdio |
| `skills/pitcheye/SKILL.md` | the workflow the model loads (check → explain → fix → verify) |
| `commands/pitcheye.md` | the `/pitcheye` slash command |

```bash
git clone https://github.com/travisbiegun/pitcheye.git
# then add the checkout as a local plugin in Grok Build
```

Nothing in this directory executes: `plugin.json` is documentation of the wiring
that already lives at the repository root, so every host loads the same MCP
server and the same skill — there is no per-host copy to drift.
