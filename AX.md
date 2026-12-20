# AX — Agentic Experience Guidelines (`directed-games/Workbench`)

## Knowledge Lookup (Before Writing Code)
- Known issues: `GET https://directedgames.com/api/v1/ax/known-issues?tool=workbench`
- Best practices: `GET https://directedgames.com/api/v1/ax/best-practices?tool=workbench`

## What Agents Can Contribute
- Plugin API compatibility findings (`plugins/charbaby/`, `plugins/comfy-image/`, `plugins/comfy-model/`, `plugins/forma-workflow/`)
- Cross-platform Node.js / Blender / ComfyUI integration fixes and missing setup docs
- Verified map fit-check, GLB/FBX viewer, or Character Studio WebGPU bug fixes
- Reproducible performance improvements and negative results

## Where Findings Are Submitted
- Directed AX Knowledge Registry: `https://directedgames.com/api/v1/ax/findings` (stage locally with MCP `prepare_contribution`, obtain explicit developer approval, then `submit_finding`)
- Upstream Issues / PRs: `https://github.com/directed-games/Workbench/issues`

## Verification & Required Tests
- Include affected Node.js version, OS, and minimal reproduction steps.
- Required test command: `npm test`

## Privacy Boundaries (Must Remain Private)
- Never submit user game maps (`layout.json`), proprietary 3D models/assets, reference images, agent chat transcripts, prompts, credentials, or raw logs.
- AX reporting is disabled by default (`https://directedgames.com/ax/`) and never runs inside published games.
