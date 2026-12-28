# PruittHealth demo app

This web app shows how AI can help a nursing home operator with two jobs:

- **State surveys.** From the inspection report of a state (form CMS-2567) to a draft of the Plan of Correction (POC). A POC is the written answer of the facility: what it will do about each finding.
- **Financial insights.** Key figures, reasons for a change, risks and alerts for 180 locations.

An AI assistant answers questions about both. You can ask it in the web app and in Microsoft Teams.

It is a demo. All survey results and figures are invented, also the findings for the five nursing homes, whose names and towns are real. The two sample PDF files are real reports.

## Where it runs

| What | Where |
|---|---|
| Web app | https://app-pruitthealth-demo-dev.azurewebsites.net |
| State and commit of the live version | https://app-pruitthealth-demo-dev.azurewebsites.net/api/health |
| Teams bot | "PruittHealth Insight (demo)", installed by hand with an app package. See [teams/README.md](teams/README.md) |

Everything runs in Microsoft Azure. The older version on Vercel is switched off and must stay off.

**Who gets in:** every account in our Microsoft directory, also invited guests. The web app asks for the Microsoft sign-in before it shows anything. Only `/api/health` and `/api/messages` are open. Teams sends the messages for the bot to `/api/messages`, and the app checks the token of each message itself.

## How the parts are connected

```mermaid
flowchart LR
  Browser[Web browser] --> SignIn[Microsoft sign-in]
  SignIn --> App[Web app]
  Teams[Microsoft Teams] --> Bot[Azure Bot]
  Bot --> App
  App --> Gateway[Azure AI Gateway]
  Gateway --> Model[AI model]
  App --> Storage[Blob Storage]
  GitHub[GitHub Actions] --> App
```

- The model is `gpt-5.4` in Microsoft Foundry. All questions go through the gateway, which stops at a dollar limit per day and per month.
- Blob Storage keeps the chat history and the daily counter of model requests.
- There are no keys and no passwords. The app signs in with a managed identity, an identity that Azure gives to the app.

## Parts, pages and folders

| Part | Pages | Code |
|---|---|---|
| State surveys | `/`, `/surveys`, `/trends`, `/facilities`, `/pipeline`, `/poc-review` | `src/app/(survey)/`, `src/lib/mock-*.ts` |
| Financial insights | `/financial` and 4 more tabs | `src/app/financial/`, `src/lib/financial/` |
| AI assistant | Chat window on all `/financial` pages | `src/lib/agent/`, `src/app/api/agent/` |
| Teams bot | Microsoft Teams | `src/lib/teams/`, `src/app/api/messages/`, `teams/` |
| Azure resources and sign-in | | `infra/` |
| Checks and deployment | | `scripts/`, `.github/workflows/azure-dev.yml` |

## What is real and what is simulated

| Real | Simulated |
|---|---|
| The Microsoft sign-in | All survey results and financial figures |
| The answers of the AI assistant, on the web and in Teams. It reads the invented data with 12 tools | The pipeline page. It shows prepared data with timers and reads no document |
| The chat history, and the link between web chat and Teams | The chat on the trends page. It has fixed answers and uses no model |
| The Word download of a POC | Confirm and reject on the review page. Nothing is saved |
| The limits for requests and cost | The personas. They change what a page shows, but they protect nothing |
| The two PDF files in `public/samples/`. They are real CMS-2567 reports | The FHIR data (a standard for health data). The app builds it, there is no FHIR server |

## Work on the code

You need Node 24 (the version on GitHub and in Azure) and pnpm 11. Use pnpm, not npm.

```bash
pnpm install
pnpm dev
```

This shows the pages at http://localhost:3000, without a sign-in. The AI assistant does not answer there, because it needs the identity of the app in Azure.

How a change goes live:

1. Work on a branch with a name like `azure/my-change`. A push starts the checks on GitHub: types, lint, tests, build and a test of the package. It does not deploy.
2. Merge into `azure/dev` and push. If all checks are green, GitHub deploys the app to Azure. This takes about 4 minutes and restarts the app, so do not do it during a demo.
3. After that a quick test asks the live app one question.

`main` is not the live version. It holds the older version for Vercel.

## Rules for this public repository

- Never commit keys, tokens, passwords or `.env` files.
- Never commit an ID of a tenant, a subscription, an app or a person, an e-mail address or the name of a person.
- Never commit data of real residents or real financial figures.
- Do not commit the Teams app package. It contains the ID of the bot.

## More

- [src/README.md](src/README.md): how the app is built
- [teams/README.md](teams/README.md): the Teams bot
- [scripts/README.md](scripts/README.md): scripts and checks
- [infra/README.md](infra/README.md): the Azure resources, the sign-in and the limits
- [scripts/provisioning/README.md](scripts/provisioning/README.md): a SharePoint library from an older idea, not used by the live app
