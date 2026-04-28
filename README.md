# FeedFrame Chrome Extension Debug Task

This folder contains a small test package for evaluating Chrome extension web development work. The task is focused on the browser extension and lightweight backend data collection behavior. 

## Contents

- `extension/`: Chrome extension files to load with Chrome's "Load unpacked" flow.
- `backend/`: Local Express backend used by the extension for interaction logging.
- `evidence/`: Put screenshots or videos here if you want to show the original bug behavior.
- `test-data/`: Optional sample payloads or exported interaction records.
- `ISSUE_BRIEF.md`: The two debugging tasks and expected deliverables.

## Running The Extension

1. Open Chrome and go to `chrome://extensions`.
2. Enable Developer Mode.
3. Click "Load unpacked".
4. Select the `extension/` folder.
5. Open `https://bsky.app/` and reproduce the UI behavior.

## Running The Backend

```bash
cd backend
npm install
cp .env.example .env
npm start
```

The extension currently points to `http://localhost:3000/api` in `extension/config.js`.

## Notes For Participants

- Focus on the Chrome extension and the interaction data flow.
- Bluesky is a third-party SPA, so fixes should be robust to layout changes and DOM updates.
- If you change the data model, briefly explain whether you are storing click events, latest user state, or both.

## Interaction Data Model

- The extension sends append-only interaction events with a stable `event_id`.
- The backend stores these in `interaction_events` (idempotent by `event_id`) to preserve raw click history.
- The backend also upserts `interaction_states` for toggle actions (`like`, `repost`, `bookmark`) so net state is queryable without inflating engagement.
- A like then unlike remains two raw events, but latest state is `current_state: false`.
