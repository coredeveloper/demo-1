# SharePoint library for an older idea

**The live app does not use this folder.** The live Teams bot reads its data from the app and needs no SharePoint. See [../../teams/README.md](../../teams/README.md).

An earlier idea was an agent in Copilot Studio (the tool of Microsoft to build agents) that reads survey reports from SharePoint. The script `Deploy-SurveyLibrary.ps1` prepares SharePoint for that: it creates a library with folders, uploads 30 invented CMS-2567 reports and can set who may read which folder.

## 1. Create the PDF files

In the main folder of the repository, after `pnpm install`:

```bash
pnpm gen:pdfs
```

The files are then in `scripts/out/2567/FL` and `scripts/out/2567/GA`. Git ignores this folder.

## 2. Prepare once

You need PowerShell 7.4 or newer, a SharePoint site and the right to change it.

```powershell
Install-Module PnP.PowerShell -Scope CurrentUser
# PnP signs in with its own app registration in Microsoft Entra:
Register-PnPEntraIDAppForInteractiveLogin -ApplicationName "PnP-Provisioning" -Tenant <tenant>.onmicrosoft.com
```

Only if each region gets its own readers: create two security groups in Microsoft Entra, add test users and note the Object ID of each group. The command is in the PowerShell module `Microsoft.Graph.Groups` and needs the permission `Group.ReadWrite.All`.

```powershell
New-MgGroup -DisplayName 'srv-FL-surveyors' -MailEnabled:$false -SecurityEnabled:$true -MailNickname 'srvFLsurveyors'
New-MgGroup -DisplayName 'srv-GA-surveyors' -MailEnabled:$false -SecurityEnabled:$true -MailNickname 'srvGAsurveyors'
```

## 3. Run the script

In the folder `scripts/provisioning`:

```powershell
# Library, folders and files. Everybody who can read the site can read them:
./Deploy-SurveyLibrary.ps1 -SiteUrl https://<tenant>.sharepoint.com/sites/<site> -ClientId '<ID of the PnP app>'

# The same, and each group reads only its region:
./Deploy-SurveyLibrary.ps1 `
  -SiteUrl https://<tenant>.sharepoint.com/sites/<site> `
  -ClientId '<ID of the PnP app>' `
  -RegionGroups @{ FL = '<ID of the FL group>'; GA = '<ID of the GA group>' }
```

This creates the library `CMS-2567 Surveys` with the folders `FL`, `GA` and `restricted-demo`. The last one holds one report from Florida. With `-RegionGroups` only the FL group can read it.

You can run the script again. It uses the same library and uploads the files again.

## 4. Connect Copilot Studio

In Copilot Studio, add the address of the library to the agent as a knowledge source of the type SharePoint. Then publish the agent to Teams.

`POST /api/poc-draft` of the live app is closed without the Microsoft sign-in. A flow in Copilot Studio or Power Automate that calls it gets 401 unless it sends a token. This repository has no such flow.

## Notes

- The script sets the rights for a security group of Microsoft Entra. A Microsoft 365 group needs another form of the login name. See the comment in the function `Grant-FolderRead`.
