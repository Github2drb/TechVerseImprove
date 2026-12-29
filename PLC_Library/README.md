# PLC Function Block Library

This folder holds the shared, version-controlled PLC function block programs
contributed by the controls engineering team through the DRB TechVerse portal.

## How it works

- Engineers open the **PLC Library** from the dashboard (the "PLC Library" card)
  or the CPU icon next to the notification bell, or at `/plc-library` on
  https://drbtechverse.in/.
- Each upload is stored here under `PLC_Library/<Category>/<library>/v<n>__<filename>`.
- Version numbers are assigned automatically and increment on every new upload of
  the same library, so older versions are always preserved and downloadable.
- Version metadata, uploader, and approvals are tracked in `plc-library.json`
  (in the `Controls_Team_Tracker` data repository).
- A library marked **Approved by all** (every engineer on the master list has
  approved its latest version) appears in the right-hand sidebar of the page.

### Categories

- Solenoid Actuation
- Servo Communication and Actuation
- Servo Movement
- Servo Press

Files in this folder are managed automatically — upload through the portal rather
than committing here by hand.
