# Scripts and checks

The checks run on GitHub. You can also run them on your computer. Each push to a branch `azure/...` starts the workflow `.github/workflows/azure-dev.yml`. Look at the result on GitHub or with `gh run watch`.

Run the commands in the main folder of the repository. `pnpm exec` needs the packages of the app. If they are missing, pnpm installs them first.

## Checks

They use no Azure, send no question to the model and cost nothing. To run one: `pnpm exec tsx scripts/checks/<name>.check.ts`

| File in `scripts/checks/` | What it checks |
|---|---|
| `ai.check.ts` | Requests to the model: sign-in, daily limit, second tries, errors, log |
| `base.check.ts` | Address of the caller, request limits, error texts, security versions of packages |
| `charts.check.ts` | Charts and text in the chat window |
| `joined.check.ts` | The whole web chat with a fake model and a fake storage |
| `sign-in.check.ts` | `infra/sign-in.sh` with a fake Azure, and the same setting in the template |
| `smoke.check.ts` | The test script `smoke.mjs` and the Teams package |
| `storage.check.ts` | Chat history, link with Teams, daily counter |
| `surveys.check.ts` | Dates of the surveys on a server that runs for days, and the fonts |
| `teams.check.ts` | The Teams bot: token check, sign-in, one final message for each question |
| `web.check.ts` | `/api/agent`, `/api/pair`, `/api/poc-draft` and the chat window |
| `run.sh`, `run.test.sh` | Run all checks and report the result, and a test of that |

`scripts/verify-financial-tieout.ts` checks that the financial figures add up: `pnpm exec tsx scripts/verify-financial-tieout.ts`

The workflow also checks types and code style (lint). Lint findings stop the run only in `src/lib/agent`, `src/lib/teams`, `src/app/api` and `scripts`. In other folders they are only listed.

If the message of the newest commit contains `[expect-red]`, only the checks run, and one of them must fail. This proves that a new check finds a mistake. Such a commit is never deployed.

## Tests of the package and of the live app

| Command | What it does | Cost |
|---|---|---|
| `node scripts/package-test.mjs --zip <file> --commit <sha>` | Starts the built package with a fake Azure and asks for pages and answers. Only on GitHub | none |
| `node scripts/smoke/smoke.mjs --url <address> --only closed` | Checks from outside that nothing is open without a sign-in | none |
| `node scripts/smoke/smoke.mjs --url <address> --only rate-limit` | Checks the request limit. After it the chat refuses your address for 10 minutes | none |
| `node scripts/smoke/smoke.mjs --url <address> --level quick` | Pages, bot, sign-in and one question. GitHub runs it after each deployment | one question |
| `node scripts/smoke/smoke.mjs --url <address> --level full` | The same and all 13 questions in `questions.json` | 13 questions, at most 16 |

A question costs money and counts for the daily limit. `rate-limit`, `quick` and `full` need an access token for the web app in the variable `SMOKE_TOKEN`, because the app asks for a sign-in. The job `smoke` in the workflow shows how to get it. Never print it. Exit codes: 0 passed, 1 failed, 2 stopped by a usage limit.

## Tools

| Command | What it does |
|---|---|
| `node scripts/teams-package.mjs <folder>` | Builds the package for Teams. See [../teams/README.md](../teams/README.md) |
| `pnpm gen:pdfs` | Creates 30 invented CMS-2567 reports as PDF in `scripts/out/2567/`. It first deletes the old ones. The live app does not use them |
| `scripts/provisioning/Deploy-SurveyLibrary.ps1` | Uploads these PDFs to SharePoint. The live app does not use it. See [provisioning/README.md](provisioning/README.md) |
