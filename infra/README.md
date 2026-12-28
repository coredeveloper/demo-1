# Azure resources of the demo app

This folder describes all Azure resources of the demo app as one template. One command creates or updates them. For the app itself read [../README.md](../README.md), for the Teams bot read [../teams/README.md](../teams/README.md).

This repository is public. Never write an ID of a tenant, a subscription, an app or a person into it, and never an e-mail address.

| File | Content |
|---|---|
| `main.json` | The template (ARM JSON). It creates the resource group and everything inside it |
| `main.parameters.json` | The values that are live or will be live after the next run |
| `approved-resources.txt` | The 33 approved resources and the allowed replacements |
| `sign-in.sh` | Switches the sign-in for the web pages on and off. See "Sign-in for the web pages" |

A question goes from the web chat or the Teams bot to the web app, then to Azure AI Gateway (the proxy), then to the model in Microsoft Foundry. The app signs in with its managed identity, an Azure identity without a password.

## Before the first run

1. Sign in with `az login` and a second factor (MFA). Azure refuses every change without it.
2. Write the file `local.parameters.json` in a folder outside every repository. It holds `alertEmail`, `teamTag` and `costCenterTag`:

   ```json
   {
     "$schema": "https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentParameters.json#",
     "contentVersion": "1.0.0.0",
     "parameters": {
       "alertEmail": { "value": "alert@example.com" },
       "teamTag": { "value": "..." },
       "costCenterTag": { "value": "..." }
     }
   }
   ```

3. Set `budgetStartDate` in `main.parameters.json` to the first day of the current month, for example `2026-12-01`.
4. Create the Entra app `app-pruitthealth-agent` for the bot. The commands below read its ID each time.
5. Check the App Service quota for the plan B1 in the region of `webLocation`. First set the lines from "Commands" in your shell. This command prints only usage and limit of B1:

   ```bash
   R=westus3
   az rest --method get --url "https://management.azure.com/subscriptions/{subscriptionId}/providers/Microsoft.Web/locations/$R/usages?api-version=2024-11-01" \
     --query "value[?name.value=='B1'].{usage:currentValue, limit:limit}" -o table 2>&1 | mask
   ```

   Go on only if the limit is higher than the usage. The preview and `az deployment sub validate` do not check this. On 2026-12-26 the limit in West US 3 was 30 with 0 used, and the limit in East US 2 was 0. So the plan and the web app are in West US 3. The owner of the demo approved this on 2026-12-26. Another region or a larger plan needs a new approval.

## Commands

Use Git Bash in the main folder of the repository. Set these lines again in every new shell. `mask` hides IDs and addresses in the output.

```bash
export MSYS_NO_PATHCONV=1; set -o pipefail
P="<folder outside the repository>/local.parameters.json"
mask() { sed -E -e 's/[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}/<id>/g' -e 's/[A-Za-z0-9._%+#-]+@[A-Za-z0-9.-]+/<mail>/g'; }
bot() { az ad app list --filter "displayName eq 'app-pruitthealth-agent'" --query '[0].appId' -o tsv; }
```

Preview. It changes nothing:

```bash
az deployment sub what-if --name pruitthealth-demo-dev -l eastus2 --template-file infra/main.json \
  --parameters @infra/main.parameters.json --parameters "@$P" --parameters botAppId="$(bot)" \
  --result-format ResourceIdOnly --no-pretty-print --exclude-change-types Ignore NoChange 2>&1 | mask
```

Go on only if every line is Create, Deploy, Modify or Unsupported and is in the approved part of `approved-resources.txt`. Stop if you see Delete.

A preview without errors does not prove that the run will work. It does not check the limits of the gateway, the bot, the runtime of the web app or the quota for the plan. Check these after the run. It also hides empty lists, so it never shows `counterKey`.

Run, then look at the state and the results:

```bash
az deployment sub create --name pruitthealth-demo-dev -l eastus2 --template-file infra/main.json \
  --parameters @infra/main.parameters.json --parameters "@$P" --parameters botAppId="$(bot)" \
  --no-wait -o none 2>&1 | mask
az deployment sub show --name pruitthealth-demo-dev --query properties.provisioningState -o tsv
az deployment sub show --name pruitthealth-demo-dev --query properties.outputs.webAppUrl.value -o tsv
```

The results are `webAppName`, `webAppUrl`, `gatewayHost`, `appIdentityPrincipalId` and `deployIdentityClientId`. The last two are IDs. Put them directly into the next command and do not print them.

To test one other value, add it at the end of the parameters, for example `dayCostLimitUsd=0.01`. The next normal run sets the value of the file again.

Static check with sample values. It works without MFA and does not ask the Azure services, so it finds only errors in the template itself:

```bash
az deployment sub what-if --name pruitthealth-demo-dev -l eastus2 --validation-level Template --template-file infra/main.json \
  --parameters @infra/main.parameters.json --parameters botAppId=00000000-0000-0000-0000-000000000000 \
  webAuthAppId=00000000-0000-0000-0000-000000000000 \
  alertEmail=alert@example.com teamTag=sample costCenterTag=sample 2>&1 | mask
```

## Order of the first runs

This was done on 2026-12-26. You need it again only if you create everything new.

1. Preview.
2. Run with `dayCostLimitUsd=0.01`. This tests if the gateway really stops at the dollar limit.
3. Set `deployBudget` to `false` in `main.parameters.json`, because the budget now exists. Commit it.
4. Add the trust rule to the Entra app, so that the bot can sign in with the identity of the app. Azure calls it a federated credential. [Microsoft describes the steps](https://learn.microsoft.com/entra/workload-id/workload-identity-federation-config-app-trust-managed-identity). The values:
   - Issuer: `https://login.microsoftonline.com/<tenant ID>/v2.0`
   - Subject: the result `appIdentityPrincipalId` of the run
   - Audience: `api://AzureADTokenExchange`
5. Send small streamed calls until the gateway answers 403 with `LLM cost quota is exceeded`.
6. Test the month limit in the same way with `monthCostLimitUsd=0.01` and the normal day limit. Wait four minutes after the run. The money counted so far stays, so the next small call must get 403. On 2026-12-26 a call two minutes after the run still passed, and the next one after three and a half minutes got 403.
7. Run again with the values of the file.

The first run and all later runs use the same content filter, `Microsoft.DefaultV2`.

## Values that you may change

| Parameter | Test phase | Now | Note |
|---|---|---|---|
| `dayCostLimitUsd` | 10.9 | 4.5 | Dollar limit a day in the gateway, for all callers together. In real money this was about $12 in the test phase and is now about $5. Text, because of values like 0.01 |
| `monthCostLimitUsd` | 54 | 54 | Dollar limit a month in the gateway. In real money this is about $60. The gateway counts with the global price of the model ($2.50 and $15 for a million tokens), but the price of our Data Zone deployment is 10% higher. So both values are the approved amount divided by 1.1, rounded down |
| `modelCallsPerDay` | 600 | 250 | Limit in the app. 0 refuses every question |
| `maxOutputTokens` | 8000 | | 4000 if the model quota is too small. Measured on 2026-12-26: Azure does not count this limit against the model quota |
| `reasoningEffort` | low | | `medium` if the answers are too weak |
| `modelCapacity` | 100 | | 50 or 30 if Azure refuses 100 |
| `modelName`, `modelVersion` | `gpt-5.4`, `2026-03-05` | | Always change both together. The first choice was `gpt-5.6-terra`, `2026-07-09`. Azure refuses it for this subscription at the moment. Do not run validate, a preview or a deployment with it before Microsoft has lifted the block. The static check is allowed. Read "Change of the model" first |
| `contentFilterName` | `Microsoft.DefaultV2` | | `survey-text` only after the owner said yes. Read "Content filter" first |
| `webLocation` | `westus3` | | Approved by the owner on 2026-12-26 for the plan and the web app. Do not change it any more: it is possible only while plan and web app do not exist |

`directFoundry` stays `false`. With `true` the app goes around the gateway and the dollar limits do not work. This needs a new approval. Going back to `false` does not remove the extra role from the app.

### Content filter

The model uses `Microsoft.DefaultV2`, the default filter of Microsoft. It blocks content of medium and high severity. The template also creates the filter `survey-text`, but no model uses it.

`survey-text` blocks only high severity, because survey citations describe neglect and injuries. It also does not name the two checks for protected material, which the default filter has. So it blocks less than the default and needs the approval of the owner. Use it only if a test shows that the default filter blocks survey texts. Azure accepts it for the model only when it already exists, so it is not possible in the first run.

Do not "correct" the value `High` in the template. `severityThreshold` `High` blocks only high severity. The Foundry portal calls the same setting blocking level `Low`.

### Change of the model

Change `modelName` and `modelVersion`. Do it shortly after 00:00 UTC, because the day limit starts again then. The dollar limits belong to the alias of one model. After the change the old alias stays and the new alias has its own limits, so the amounts of both can add up.

If you change the model in the middle of a month, lower `monthCostLimitUsd` for the rest of the month:

1. Read the amount already used in this month in the cost analysis of the resource group in the Azure portal. This is real money. For this pay-as-you-go subscription it can be up to 72 hours behind.
2. Take $60, subtract this amount and also three times the day limit in real money ($5).
3. Divide the result by 1.1 and write it into `monthCostLimitUsd`. Set it back to 54 on the first day of the next month.

If the change is not shortly after 00:00 UTC, lower `dayCostLimitUsd` in the same way for the rest of that day.

## Sign-in for the web pages

Approved and switched on on 2026-12-28.

Azure App Service asks for the sign-in, in front of the app. The app has no code for it. There is no password: the registration `app-pruitthealth-web` in Microsoft Entra only receives the ID token of the person who signs in. Without a credential, App Service uses the OAuth 2.0 implicit flow. Microsoft does not recommend this flow. This demo uses it because it needs no password and no new app setting. The alternative without a password is a managed identity as the credential (app setting `OVERRIDE_USE_MI_FIC_ASSERTION_CLIENTID`).

The sign-in needs commit `5918369` of the app or a newer one. The live app has it. Older versions do not say when a sign-in has ended, and they could count all visitors as one.

```bash
bash infra/sign-in.sh check   # shows what is there, changes nothing
bash infra/sign-in.sh on      # creates what is missing, switches on, tests from outside
bash infra/sign-in.sh off     # switches off, keeps the registration
```

`on` and `off` restart the web app and take about 3 minutes. They need `az login` with a second factor. They do not touch the app settings. If a test after `on` fails, the script switches the sign-in off again. A longer test from outside, without a question to the model: `node scripts/smoke/smoke.mjs --url https://<address> --only closed`.

Who can enter:

- Every account of our own Entra tenant, also the guests of this tenant. Any other account gets an error page of Microsoft. Each person agrees once at the first sign-in.
- Every app and service identity of the tenant that asks Entra for a token for this registration. It needs no permission for that. GitHub Actions does this in the job `smoke` with `id-pruitthealth-demo-deploy`.

A sign-in lasts 8 hours. After that the chat window asks the user to reload the page.

What stays open:

| Path | Why |
|---|---|
| `/api/messages` | Teams sends the messages for the bot there. The app checks the token of each message itself |
| `/api/health` | The health check of App Service and the deployment read it. It shows only the state and the commit |

Everything else is closed.

The commands for the template above do not name `webAuthAppId`, and then the template leaves the sign-in as it is, on or off. With `webAuthAppId` the template writes the same setting as the script, but it does not test it. Use it only to create the web app again. Add it at the end of the parameters:

```bash
webAuthAppId="$(az ad app list --filter "displayName eq 'app-pruitthealth-web'" --query '[].appId' -o tsv)"
```

## Rules for every later run

- Always use the same `--name` and `-l eastus2`. Azure refuses the same name with another location.
- The same person must run it again. Three roles belong to the person who ran it first, and Azure does not let a role move to another person. With another account the run fails with `RoleAssignmentUpdateNotPermitted`. The same error comes if somebody deleted and created an identity or the gateway again. Then the old role assignment must be deleted first, and that needs an approval.
- In a new month `deployBudget` must be `false`. Azure does not accept a start date in a past month. If the budget was never created, write the first day of the new month into `budgetStartDate`.
- Always use the same Entra app for the bot.
- The GitHub environment `azure-dev` with the branch rule `azure/dev` and the variable `AZURE_DEPLOY` exist. If you ever create them again, create the environment with its rule first. The deploy identity has rights only on this web app, but it can read the app settings there, and the code that it deploys runs with the identity of the app. The branch rule is the protection.
- The shared keys of the log workspace are switched off. The preview does not show this. Read `features.disableLocalAuth` of the workspace back after the run. It must be `true`. After the first run, check that the logs of the web app arrive.
- Each run writes the complete list of app settings and all tags. Something that somebody added by hand in the portal is lost. Add it to the template instead.
- A run restarts the web app if an app setting changes, for example `modelCallsPerDay`. Do not run it during a demo. The first runs took 7 to 12 minutes, almost all of it for the Foundry resource. The model answers during that time. Three later runs on 2026-12-26 took about two minutes each. The app stayed reachable, because Azure starts the new server before it stops the old one.
- After a run, open the Teams channel of the bot in the portal once and check that it is still active. The template sets `acceptedTerms`, because the terms of Teams were accepted for this bot. Whoever runs it for a new bot accepts them with the run.
- Changed limits need up to four minutes until they work. The money counted so far stays.
- The preview cannot calculate values that Azure knows only after the creation. So it can show Modify for the app settings, the bot and the roles, although nothing changes.
- For the full list of property changes, run the preview without `--result-format`. On 2026-12-26 it showed 20 lines with Modify and no other kind. Without a changed value in the file, only these differences are normal:
  - `Delete` of a property that the template does not name, for example `endpoints`, `scope`, `currentCapacity`, `iconUrl` or a log category that is off. Azure filled these in itself and keeps them.
  - `principalId`, the address of the bot and the app settings, because the preview shows the formula or no old value.
  - `siteConfig` of the web app, because the preview does not read the old values. Compare them with `az webapp config show`.
  - `deploymentEnvironment` of the Teams channel. The template does not set it.
  - `Create` of `publicNetworkAccess` for the bot. The template sets it each time, but Azure does not return this value.

## Read the logs

The log of the web app goes to the workspace `log-pruitthealth-demo-dev` and stays there for 30 days. This shows the newest 20 lines. It needs the extension `log-analytics` of the Azure CLI and the lines from "Commands":

```bash
W="$(az resource show -g rg-pruitthealth-demo-dev -n log-pruitthealth-demo-dev \
  --resource-type Microsoft.OperationalInsights/workspaces --query properties.customerId -o tsv)"
az monitor log-analytics query -w "$W" -o table --analytics-query \
  'AppServiceConsoleLogs | where TimeGenerated > ago(1d) | top 20 by TimeGenerated | project TimeGenerated, ResultDescription' 2>&1 | mask
```

## If something goes wrong

- A run fails in the middle: read the error with `az deployment operation group list --resource-group rg-pruitthealth-demo-dev --name hosting --query "[?properties.provisioningState=='Failed'].properties.statusMessage" 2>&1 | mask`. Fix the cause and run the same command again. Finished resources stay.
- Go back to older values: get the older file with `git checkout <commit> -- infra/main.parameters.json infra/main.json`, make a preview and run it. Before you run it, check that `deployBudget` is `false`.
- Stop all model calls at once: run with `modelCallsPerDay=0`.
- Go back to an older version of the app: this is not done here. Run the older GitHub Actions run again. GitHub allows this for 30 days after the first start of that run. Do not go back to a version before commit `5918369` while the sign-in is on. Such a version does not fit the sign-in, and its quick test fails. Without the sign-in everybody can open the app, so switch it off only after the owner said yes.

The template never deletes a resource. After a change of the model, the old deployment and its alias stay. Deleting something needs its own approval. A deleted Foundry resource can also block its quota for up to 48 hours.

## Not included yet

Key Vault, Application Insights, Claude, a second instance and a custom domain.
