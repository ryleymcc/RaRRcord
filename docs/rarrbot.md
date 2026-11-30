# Run @rarrbot

The RaRRcord bot runs on your computer and uses either a Google AI Studio API key or a local Ollama model. It signs in through RaRRcord's built-in username and password flow and posts replies as its own account. It needs Node.js 22.13 or later and a RaRRcord instance using local accounts. The script uses the existing RaRRcord API and has no npm dependencies.

## Create the account once

1. Open your RaRRcord instance in a private browser window. Create an account with the username **rarrbot**, a dedicated password, and the instance's member registration code. Finish onboarding to request membership.
2. Approve **rarrbot** in RaRRcord's admin panel and leave its role as **member**. Add it to any additional servers or private channels where you want it to respond.

## Run with Google AI Studio

Create or copy your key from [Google AI Studio](https://aistudio.google.com/api-keys). Open PowerShell in the repository and run the following. The prompts hide your password and key.

```powershell
$env:RARRBOT_PROVIDER = 'gemini'
$env:RARRBOT_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'RaRRcord bot password' -AsSecureString)).Password
$env:GEMINI_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Google AI Studio API key' -AsSecureString)).Password
try {
  node --experimental-strip-types scripts/rarrbot.mjs
} finally {
  Remove-Item Env:RARRBOT_PASSWORD, Env:GEMINI_API_KEY -ErrorAction SilentlyContinue
}
```

Gemini defaults to [Gemini 3.5 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite). Set `RARRBOT_MODEL` to use a different text model. Set `RARRBOT_URL` to your instance's HTTPS origin if it differs from `https://rarrcord.api1.ca`. The bot sends your mention and the preview of any message you explicitly reply to to Google for generation. Members who can reach the bot can consume your Gemini API quota.

## Run with local Ollama

Start Ollama, run `ollama list`, and use an installed local model. In the PowerShell example above, set `$env:RARRBOT_PROVIDER = 'ollama'`, omit the Google key prompt, and add `$env:RARRBOT_MODEL = 'your-model:tag'`. The bot sends the same request data to Ollama at `127.0.0.1:11434`.

## Ask a question

When the terminal says the bot is listening, send a message such as `@rarrbot Draft a short welcome message for this server`. The bot replies in the same conversation. Reply to an existing message and include `@rarrbot` to give it that message's text preview. The bot provides text answers in chat, including code or instructions you can review yourself.

Keep the terminal running for the bot to respond. Press Ctrl+C to stop it. Each launch starts listening from the newest message, so mentions sent while it was offline are skipped.
