# Azure resources of the demo app

This folder describes all Azure resources of the demo app as one template. One command creates or updates them.

This repository is public. Never write an ID of a tenant, a subscription, an app or a person into it, and never an e-mail address.

| File | Content |
|---|---|
| `main.json` | The template (ARM JSON). It creates the resource group and everything inside it |
| `main.parameters.json` | The values that are live or will be live after the next run |
| `approved-resources.txt` | The 32 approved resources and the allowed replacements |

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

Go on only if every line is Create, Deploy, Modify or Unsupported and is in `approved-resources.txt`. Stop if you see Delete.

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
  alertEmail=alert@example.com teamTag=sample costCenterTag=sample 2>&1 | mask
```

## Order of the first runs

1. Preview.
2. Run with `dayCostLimitUsd=0.01`. This tests if the gateway really stops at the dollar limit.
3. Set `deployBudget` to `false` in `main.parameters.json`, because the budget now exists. Commit it.
4. Add the trust rule to the Entra app, so that the bot can sign in with the identity of the app.
5. Send small streamed calls until the gateway answers 403 with `LLM cost quota is exceeded`.
6. Run again with the values of the file.

## Values that you may change

| Parameter | Test phase | Later | Note |
|---|---|---|---|
| `dayCostLimitUsd` | 12 | 5 | Dollar limit a day in the gateway, for all callers together. Text, because of values like 0.01 |
| `monthCostLimitUsd` | 60 | 60 | Dollar limit a month in the gateway |
| `modelCallsPerDay` | 600 | 250 | Limit in the app. 0 refuses every question |
| `maxOutputTokens` | 8000 | | 4000 if the model quota is too small |
| `reasoningEffort` | low | | `medium` if the answers are too weak |
| `modelCapacity` | 100 | | 50 or 30 if Azure refuses 100 |
| `modelName`, `modelVersion` | `gpt-5.6-terra`, `2026-07-09` | | Always change both together. The replacement is `gpt-5.4`, `2026-03-05` |
| `webLocation` | `eastus2` | | `eastus` if Azure refuses the plan. Possible only while plan and web app do not exist |

`directFoundry` stays `false`. With `true` the app goes around the gateway and the dollar limits do not work. This needs a new approval. Going back to `false` does not remove the extra role from the app.

## Rules for every later run

- Always use the same `--name` and `-l eastus2`. Azure refuses the same name with another location.
- The same person must run it again. Three roles belong to the person who ran it first, and Azure does not let a role move to another person. With another account the run fails with `RoleAssignmentUpdateNotPermitted`. The same error comes if somebody deleted and created an identity or the gateway again. Then the old role assignment must be deleted first, and that needs an approval.
- In a new month `deployBudget` must be `false`. Azure does not accept a start date in a past month. If the budget was never created, write the first day of the new month into `budgetStartDate`.
- Always use the same Entra app for the bot.
- Each run writes the complete list of app settings and all tags. Something that somebody added by hand in the portal is lost. Add it to the template instead.
- A run can restart the web app. Do not run it during a demo.
- After a run, open the Teams channel of the bot in the portal once and check that it is still active. The template does not accept the terms of Teams for you.
- Changed limits need about a minute until they work. The money counted so far stays.
- The preview cannot calculate values that Azure knows only after the creation. So it can show Modify for the app settings, the bot and the roles, although nothing changes.

## If something goes wrong

- A run fails in the middle: read the error with `az deployment operation group list --resource-group rg-pruitthealth-demo-dev --name hosting --query "[?properties.provisioningState=='Failed'].properties.statusMessage" 2>&1 | mask`. Fix the cause and run the same command again. Finished resources stay.
- Go back to older values: get the older file with `git checkout <commit> -- infra/main.parameters.json infra/main.json`, make a preview and run it. Before you run it, check that `deployBudget` is `false`.
- Stop all model calls at once: run with `modelCallsPerDay=0`.
- Go back to an older version of the app: this is not done here. Run the older GitHub Actions run again.

The template never deletes a resource. After a change of the model, the old deployment and its alias stay and still have their own limits. Deleting something needs its own approval. A deleted Foundry resource can also block its quota for up to 48 hours.

## Not included yet

Key Vault, Application Insights, Claude, a second instance and a custom domain.
