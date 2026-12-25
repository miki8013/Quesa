# Quesa Telegram Support Bot

Quesa is a Telegram customer-support bot built with Node.js and Telegraf. It combines a local FAQ knowledge base with typo-tolerant matching and routes unresolved questions to human support.

## Features

- **FAQ matching:** matches user messages against keywords stored in `faqs.json`
- **Typo tolerance:** normalizes text and uses edit-distance matching for likely spelling mistakes
- **Suggested answers:** can return the closest FAQ matches when a message is ambiguous
- **Ticket escalation:** creates support ticket references and routes escalations to the configured support contact
- **Support distribution:** rotates across configured support links using round-robin selection
- **Health server:** includes an Express HTTP server for hosting platforms that expect an HTTP listener

## Tech stack

- Node.js
- Telegraf (Telegram Bot API)
- Express
- JSON FAQ data store

## Run locally

Requirements: Node.js and npm.

```bash
git clone https://github.com/miki8013/Quesa.git
cd Quesa
npm install
```

Create a `.env` file:

```env
BOT_TOKEN=your_telegram_bot_token
SUPPORT_EMAIL=support@example.com
SUPPORT_PHONE=+251900000000
SUPPORT_HOURS=Monday-Saturday, 9 AM-6 PM
SUPPORT_CHAT_ID=your_admin_chat_id
SUPPORT_LINKS=@support1,@support2
PORT=3000
```

Only `BOT_TOKEN` is required to initialize the bot. Configure the support values for your own deployment and replace the example contact details.

Start the bot:

```bash
npm start
```

## FAQ data

Edit `faqs.json` to add or update the bot's answers and matching keywords. Keep each FAQ entry consistent with the structure used by the existing file.

## Operational notes

- Ticket numbering is held in memory and resets when the process restarts.
- Keep the bot token and private support details out of source control.
- Use a persistent ticket store if ticket history must survive restarts or multiple instances.

## Author

Developed by [Michael Wassie](https://github.com/miki8013).
