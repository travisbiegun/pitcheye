# PitchEye for Claude Code

```bash
/plugin marketplace add pitcheye/nextgen
/plugin install pitcheye@pitcheye
```

Manual equivalent (no plugin host):

```bash
claude mcp add pitcheye -- npx -y @pitcheye/mcp
```

- `/pitcheye` — the check → explain → fix → `verify_fix` loop, as one command.
- `hooks/pre-commit.json` — blocks a `git commit` while Pitcheye reports errors.
  Add it to your settings to opt in (`hooks` is not enabled by a plugin alone).
