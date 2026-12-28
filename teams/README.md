# The Teams bot

The bot "PruittHealth Insight (demo)" answers in a chat with one person in Microsoft Teams. It is the same AI assistant as in the web app, with the same data and the same limits.

This folder holds only the Teams app package: `manifest.template.json` and two icons. The code of the bot is in `src/lib/teams/` and `src/app/api/messages/route.ts`.

## How a message travels

1. A person writes to the bot in Teams. Teams gives the message to the Azure Bot, the entry in Azure that connects Teams with our app.
2. Azure Bot sends it to `POST /api/messages` of the app. This address is open, but the app checks the token of each message: the signature of Microsoft, our bot, the Teams channel and our Microsoft directory. A message without a right token gets 401.
3. The app answers this request at once. Then the AI assistant works on the question.
4. The app sends the answer back to Teams in new requests. The text grows while the assistant writes. Exactly one final message ends each answer.

Teams shows text only. Where the web app would show a chart, Teams shows "(chart available on the dashboard)".

**Sign-in of the bot without a password.** The app has a managed identity, an identity that Azure gives to it. The registration `app-pruitthealth-agent` in Microsoft Entra (the service for accounts and sign-in) trusts this identity. So the app gets a token as the bot, and there is no password that somebody could lose or steal.

`GET /api/messages` shows the state. `"configured":true` and `"outboundAuth":"ok"` mean that all settings are there and the bot can sign in. Only a real question in Teams proves that an answer arrives.

## What the package allows

- Only a personal chat. The bot cannot be added to a team, a channel or a group chat.
- No files. The app asks for no permissions in Teams or Microsoft 365.
- Four suggested questions.

## Build the package

You need Node 24 and the Azure CLI, signed in with `az login`. Use Git Bash in the main folder of the repository:

```bash
BOT_CLIENT_ID="$(az ad app list --filter "displayName eq 'app-pruitthealth-agent'" --query '[0].appId' -o tsv)" \
  node scripts/teams-package.mjs "<folder outside the repository>"
```

The script writes `pruitthealth-teams.zip` into that folder. The file contains the ID of the bot, so never commit it. The script refuses a folder inside a repository.

You need a new package only if the manifest, an icon or the ID of the bot changes. A change of the app itself needs no new package.

## Install the package by hand

Each person does this once, with an account of our own organisation. It is not tested with a guest account.

Build the package first, or ask the owner of the demo for it.

1. In Teams on a computer or in the browser, open **Apps**, then **Manage your apps**, then **Upload an app**.
2. Choose **Upload a custom app** and select `pruitthealth-teams.zip`.
3. Choose **Add**, then **Open**. The bot sends a welcome message.

If **Upload a custom app** is missing, your organisation does not allow it for you. A Teams administrator has two ways to help:

- Allow it: [Teams admin center](https://admin.teams.microsoft.com), **Teams apps** > **Setup policies**, switch on **Upload custom apps**. Also check **Teams apps** > **Manage apps** > **Actions** > **Org-wide app settings**: **Let users interact with custom apps in preview** must be on. Microsoft says that a change can take up to 24 hours.
- Upload it for everybody: **Teams apps** > **Manage apps** > **Actions** > **Upload new app**. Microsoft says that people see the app after a few hours.

## Use it in another organisation

One running app serves one bot and one Microsoft directory. The package from here does not work for accounts of another directory. Another organisation needs its own copy of everything:

1. A registration for the bot in its own Microsoft Entra, only for its own directory.
2. Its own copy of the Azure resources. See [../infra/README.md](../infra/README.md). Change the names of the resources in `infra/main.json`, `infra/sign-in.sh` and the workflow, because some of them can exist only once in Azure. Also change the name of the GitHub repository in `infra/main.json`. The template creates the Azure Bot (free plan F0, one directory), the Teams channel and the settings `BOT_CLIENT_ID` and `BOT_TENANT_ID`. Whoever runs it accepts the terms of the Teams channel.
3. A trust rule on the registration for the managed identity of the app, so that the bot needs no password. Its values are in [../infra/README.md](../infra/README.md). The registration and the identity must be in the same directory.
4. Its own package, built with the ID of its own registration.
5. The permission to upload custom apps in Teams.
