# Bootstrap Working Notes

This file is a temporary working record for bootstrap setup.

It is not the final bootstrap guide.
It only captures steps that have already been manually verified.

Bootstrap Step 1 assumes the repository runtime is available before credential checks:

1. create `.venv` if it does not exist
2. install repository dependencies
3. then obtain and validate credentials / base URLs below

---

## TMDB Read Token

Goal: obtain the value used for `TMDB_READ_TOKEN` in `.env`.

### What the user needs

- A TMDB account
- A signed-in browser session

### Steps

1. Sign in to TMDB.
2. Open [https://www.themoviedb.org/settings/api](https://www.themoviedb.org/settings/api).
3. When asked whether the API is for personal use, choose `Yes`.
4. In the personal-use confirmation dialog:
   - check the confirmation box
   - continue with the personal-use option
5. Complete the Developer Plan form.

### Recommended form values

- `Use Type`
  - Select `Personal`
- `Application Name`
  - Use any truthful personal project name
  - Example: `clawd-media-track (Personal)`
- `Application URL`
  - Use a real URL that represents the user or project
  - Preferred: GitHub profile URL
  - Also acceptable: repository URL for this project
- `Application Summary`
  - Example:
    `A personal-use tool for retrieving TMDB metadata to help organize and track movies and TV shows in a private media workflow.`
- `Contact Info`
  - Fill with real personal information

### Result

After submitting the form, TMDB returns to the API settings page.

On that page, copy:

- `API Read Access Token`

Use that value for:

- `TMDB_READ_TOKEN`

### Important Notes

- Do not use the short `API Key` value for this project.
- Use the long `API Read Access Token`.
- Users do not need a personal website just to complete this step.
- A GitHub profile URL or repository URL is sufficient, as long as it is real.

---

## 115 Cookie

Goal: obtain the value used for `PAN115_COOKIE` in `.env`.

### What the user needs

- A 115 account
- A browser that can install extensions

### Verified acquisition path

One verified path uses this browser extension:

- [115 Cookie Manager](https://chromewebstore.google.com/detail/115-cookie-manager/eommpjdhnkhahmekjplnkmnfbbjgpigp)

### Steps

1. Install the extension.
2. Open the extension.
3. Keep the default client type unless there is a reason to use a different one.
4. Scan the QR code with the 115 mobile app and complete login.
5. After login succeeds, copy the full cookie string shown by the extension.

### Required format

The value must be a full cookie string, not a single token.

Expected shape:

`UID=...; CID=...; SEID=...; KID=...`

At minimum, the verified working format includes:

- `UID`
- `CID`
- `SEID`
- `KID`

### Result

Use the copied full cookie string for:

- `PAN115_COOKIE`

### Important Notes

- A single token/hash is not enough for the current runtime contract.
- The runtime expects a full cookie string, not an intermediate token.
- After obtaining the cookie, either:
  - write it into `.env`, or
  - hand it to the agent so the agent can test connectivity and then write it into `.env`

---

## Optional search service

`PANSOU_BASE_URL` is optional. Leave it blank when setting up the personal library and playback. If the user wants automated tracking and already operates a compatible search service, have them enter the address in Settings or `.env`. Do not choose an endpoint for them.
