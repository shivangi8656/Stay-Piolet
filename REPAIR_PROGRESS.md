# StayPilot repair progress

Baseline main commit: `e52db5c9d9d456f131857f4553ee969d51aa42a0`.

- Resolved the dependency conflict and added the npm lockfile.
- Covered missed stair-access and two-person booking requirements in Rules Only mode.
- Added a built-dashboard HTTP integration test with an isolated hotel, operator authentication,
  server-sent events, read-only diagnostics, single-process ownership, and alternate allocation cases.
- Added GitHub verification and a Render blueprint for an authenticated dashboard with live keys unset.
- Live connectivity requires the hotel key in the local server environment. The official brief and the detailed
  prior practice report are needed to verify scoring requirements and investigate the historical score.
- Hosted live operation still requires provider authorization, approval of any paid plan, and
  a shared writer coordinator. Keep official practice and final sessions operator-initiated.
