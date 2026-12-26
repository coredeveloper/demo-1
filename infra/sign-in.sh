#!/usr/bin/env bash
#
# Sign-in for the web pages of the demo app: only accounts of our own Microsoft Entra tenant.
# Azure App Service does it in front of the app (Easy Auth). There is no password anywhere.
#
#   bash infra/sign-in.sh check   show what is there, change nothing
#   bash infra/sign-in.sh on      create what is missing, switch the sign-in on, test it from outside
#   bash infra/sign-in.sh off     switch the sign-in off, keep the registration
#
# A switch restarts the web app and takes about 3 minutes. The script never reads or writes the
# app settings, so the bot keeps its settings. It shows no IDs. A second run changes nothing
# that is already right.
#
# Exit codes: 0 = done, 1 = not done, the web app is as before, 2 = not certain, read the text,
# 130 = stopped with Ctrl+C.

set -uo pipefail
shopt -s lastpipe # the last command of a pipe can set variables
export MSYS_NO_PATHCONV=1

GROUP=rg-pruitthealth-demo-dev
APP=app-pruitthealth-demo-dev
REGISTRATION=app-pruitthealth-web
SETTING_URL="https://management.azure.com/subscriptions/{subscriptionId}/resourceGroups/$GROUP/providers/Microsoft.Web/sites/$APP/config/authsettingsV2?api-version=2024-04-01"

# Seconds. Only the tests use other values.
LIMIT=${SIGN_IN_LIMIT:-600}  # for one switch. The first one also loads the sign-in container
STEADY=${SIGN_IN_STEADY:-30} # the new answer must stay this long. The old server stops after about 20
QUIET=${SIGN_IN_QUIET:-240}  # the same, when the pages answered like this from the start
PAUSE=${SIGN_IN_PAUSE:-5}
RETRY=${SIGN_IN_RETRY:-10}   # Microsoft Entra needs some seconds until a new object is known everywhere

ID='[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
# App Service answers a program with 401 and a browser with a redirect, so this looks like a browser.
BROWSER='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

tenant="" host="" web=""
answer=""   # of the last command of az
problem=""  # why the last step failed
switched=no # what this run did with the setting of the web app: no, on, off or back
done_so_far=()

say() { printf '%s\n' "$*"; }
stop() {
  say "$*" >&2
  exit 1
}
hide() { sed -E -e "s/$ID/<ID>/g" -e 's/[A-Za-z0-9._%+#-]+@[A-Za-z0-9.-]+/<address>/g' <<< "$1"; }

# What this run has changed, and the way back.
summary() {
  local text all=("${done_so_far[@]}")
  case $switched in
    on) all+=("switched the sign-in of $APP on (setting authsettingsV2)") ;;
    off) all+=("began to switch the sign-in of $APP off") ;;
    back) all+=("switched the sign-in of $APP on and off again, so the app is as before") ;;
  esac
  if ((${#all[@]} == 0)); then
    say "This run changed nothing."
    return
  fi
  say "This run changed:"
  for text in "${all[@]}"; do say "  - $text"; done
  if [[ $switched == on || ($switched == no && $is_on == yes) ]]; then
    say "Way back: bash infra/sign-in.sh off. Do not delete the registration before that, or nobody can sign in."
    return
  fi
  ((${#done_so_far[@]} == 0)) || say "The registration does no harm and can stay. To delete it: az ad app delete --id \"\$(az ad app list --filter \"displayName eq '$REGISTRATION'\" --query '[0].appId' -o tsv)\""
}

stopped() {
  trap '' INT TERM HUP
  echo
  say "Stopped."
  summary
  [[ $switched == no ]] || say "It is not certain if the sign-in is on now. Look with: bash infra/sign-in.sh check"
  exit 130
}
trap stopped INT TERM HUP

# Runs az. Its output is in $answer, and after a failure the reason is in $problem.
azure() {
  if answer=$(az "$@" --only-show-errors 2>&1); then
    answer=${answer//$'\r'/}
    return 0
  fi
  case $answer in
    *AADSTS50076* | *MFA* | *[Mm]ulti-factor* | *[Mm]ultifactor*)
      problem="Azure wants your second factor (MFA) for changes. Run az logout, then az login." ;;
    *AuthorizationFailed* | *Authorization_RequestDenied* | *"Insufficient privileges"*)
      problem="Your account may not do this. Message: $(hide "$answer")" ;;
    *) problem="Message of Azure: $(hide "$answer")" ;;
  esac
  return 1
}

# For commands about an object that was created a moment ago.
patiently() {
  local try
  for try in 1 2 3 4 5 6; do
    "$@" && return 0
    ((try == 6)) || sleep "$RETRY"
  done
  return 1
}

read_azure() {
  command -v az >/dev/null || stop "The Azure CLI (az) was not found."
  command -v curl >/dev/null || stop "curl was not found."
  azure account show --query tenantId -o tsv || stop "You are not signed in to Azure. Run: az login"
  [[ $answer =~ $ID ]] || stop "Azure did not name the tenant of your sign-in."
  tenant=${BASH_REMATCH[0]}
  azure resource show -g "$GROUP" -n "$APP" --resource-type Microsoft.Web/sites \
    --query "join(' ', [properties.defaultHostName, properties.state])" -o tsv ||
    stop "Azure did not show the web app $APP. Is the right subscription active? $problem"
  [[ $answer =~ [A-Za-z0-9.-]+\.azurewebsites\.net ]] || stop "Azure did not name the address of the web app."
  host=${BASH_REMATCH[0]}
  [[ $answer == *Running* ]] || stop "The web app is not running. Start it first."
  callback="https://$host/.auth/login/aad/callback"
}

# ── the registration in Microsoft Entra ────────────────────────────────

FIELDS="join('|', [appId, signInAudience, to_string(web.implicitGrantSettings.enableIdTokenIssuance), to_string(web.implicitGrantSettings.enableAccessTokenIssuance), to_string(api.requestedAccessTokenVersion), join(' ', identifierUris), join(' ', web.redirectUris), to_string(sum([length(passwordCredentials || \`[]\`), length(keyCredentials || \`[]\`)]))])"

registration="" # missing, right or different
principal=""    # missing, right, limited or off
passwords=0     # and certificates

read_registration() {
  local redirects lines
  azure ad app list --filter "displayName eq '$REGISTRATION'" --query "[].$FIELDS" -o tsv || return
  web="" registration=missing principal=missing passwords=0
  [[ -n $answer ]] || return 0
  mapfile -t lines <<< "$answer"
  ((${#lines[@]} == 1)) || stop "There are ${#lines[@]} registrations with the name $REGISTRATION. The script does not know which one is right."
  judge_registration "$answer" || stop "Azure gave no clear answer about the registration $REGISTRATION."
  redirects=$(cut -d'|' -f7 <<< "$answer")
  [[ -z $redirects || $redirects == "$callback" ]] ||
    stop "The registration $REGISTRATION has another redirect address, so it may belong to something else. The script does not change it."
  read_principal
}

judge_registration() { # <line of FIELDS>
  [[ $1 =~ ^$ID ]] || return
  web=${BASH_REMATCH[0]}
  passwords=${1##*|}
  registration=different
  # One tenant, ID tokens for the sign-in, access tokens version 2 for GitHub Actions.
  [[ ${1%|*} != "$web|AzureADMyOrg|true|false|2|api://$web|$callback" ]] || registration=right
}

read_principal() {
  azure ad sp list --filter "appId eq '$web'" --query "[].join('|', [to_string(accountEnabled), to_string(appRoleAssignmentRequired)])" -o tsv || return
  case $answer in
    "") principal=missing ;;
    'true|false') principal=right ;;
    'true|'*) principal=limited ;;
    *) principal=off ;;
  esac
}

registration_is_right() {
  azure ad app show --id "$web" --query "$FIELDS" -o tsv && judge_registration "$answer" || return
  [[ $registration == right ]] || {
    problem="Microsoft Entra does not show the new values yet."
    return 1
  }
}

principal_is_right() {
  read_principal || return
  problem="The service principal of $REGISTRATION is $principal."
  [[ $principal == right || $principal == limited ]]
}

prepare_registration() {
  local settings=(--sign-in-audience AzureADMyOrg --web-redirect-uris "$callback"
    --enable-id-token-issuance true --enable-access-token-issuance false --requested-access-token-version 2)
  if [[ $registration == missing ]]; then
    done_so_far=("perhaps created the registration $REGISTRATION. Look with: bash infra/sign-in.sh check")
    # az creates no password here.
    azure ad app create --display-name "$REGISTRATION" "${settings[@]}" --query appId -o tsv || {
      done_so_far=()
      return 1
    }
    done_so_far=("created the registration $REGISTRATION in Microsoft Entra")
    [[ $answer =~ $ID ]] || {
      problem="Azure did not name the ID of the new registration."
      return 1
    }
    web=${BASH_REMATCH[0]}
  fi
  if [[ $registration != right ]]; then
    patiently azure ad app update --id "$web" "${settings[@]}" --identifier-uris "api://$web" -o none || return
    [[ $registration == missing ]] || done_so_far+=("corrected the values of the registration $REGISTRATION")
    patiently registration_is_right || return
  fi
  if [[ $principal == missing ]]; then
    patiently azure ad sp create --id "$web" -o none || return
    done_so_far+=("created the service principal (enterprise application) $REGISTRATION")
    patiently principal_is_right || return
  fi
  [[ $principal != off ]] || {
    problem="Somebody switched the service principal $REGISTRATION off in Microsoft Entra."
    return 1
  }
}

# ── the setting of the web app ─────────────────────────────────────────

# The same values are in main.json. A check compares both.
setting() { # <true or false>
  printf '%s' '{"properties":{' \
    '"platform":{"enabled":'"$1"',"runtimeVersion":"~1"},' \
    '"globalValidation":{"requireAuthentication":true,"unauthenticatedClientAction":"RedirectToLoginPage",' \
    '"redirectToProvider":"azureActiveDirectory","excludedPaths":["/api/messages","/api/health"]},' \
    '"identityProviders":{"azureActiveDirectory":{"enabled":true,' \
    '"registration":{"openIdIssuer":"https://login.microsoftonline.com/'"$tenant"'/v2.0","clientId":"'"$web"'"},' \
    '"login":{"loginParameters":["prompt=select_account"]}}},' \
    '"login":{"tokenStore":{"enabled":false}},' \
    '"httpSettings":{"requireHttps":true}}}'
}

is_on=no       # yes when the sign-in is on, with any values
on_for=""      # client ID in the setting
is_right=no    # yes when it is on and all values that matter are right

# How many settings there are that this script never writes and that could let others in or keep
# tokens. Azure can list a provider that nobody set up, so only one with an ID counts.
others() {
  local p=properties.identityProviders
  printf '%s' "to_string(length([$p.google.registration.clientId, $p.facebook.registration.appId, " \
    "$p.gitHub.registration.clientId, $p.twitter.registration.consumerKey, $p.apple.registration.clientId, " \
    "$p.legacyMicrosoftAccount.registration.clientId, $p.azureStaticWebApps.registration.clientId, " \
    "keys($p.customOpenIdConnectProviders || \`{}\`) | [0], " \
    "$p.azureActiveDirectory.validation.allowedAudiences[?@ != 'api://$web' && @ != '$web'] | [0], " \
    "properties.login.allowedExternalRedirectUrls | [0], properties.login.tokenStore.enabled, " \
    "properties.platform.configFilePath][?@]))"
}

read_setting() {
  azure rest --method get --url "$SETTING_URL" -o tsv --query "join('|', [to_string(properties.platform.enabled), to_string(properties.identityProviders.azureActiveDirectory.registration.clientId), to_string(properties.globalValidation.requireAuthentication), to_string(properties.globalValidation.unauthenticatedClientAction), to_string(properties.globalValidation.redirectToProvider), join(' ', sort(properties.globalValidation.excludedPaths || \`[]\`)), to_string(properties.identityProviders.azureActiveDirectory.registration.openIdIssuer), join(' ', properties.identityProviders.azureActiveDirectory.login.loginParameters || \`[]\`), $(others)])" || return
  [[ $answer == *'|'* ]] || {
    problem="Azure gave no clear answer about the setting of the web app."
    return 1
  }
  is_on=no is_right=no on_for=""
  [[ $answer != true\|* ]] || is_on=yes
  [[ ! $answer =~ ^[a-z]+\|($ID) ]] || on_for=${BASH_REMATCH[1]}
  [[ -z $web || $answer != "true|$web|true|RedirectToLoginPage|azureActiveDirectory|/api/health /api/messages|https://login.microsoftonline.com/$tenant/v2.0|prompt=select_account|0" ]] || is_right=yes
}

write_setting() { # <true or false>
  # Through a pipe, so that the IDs are in no file and on no command line.
  setting "$1" | azure rest --method put --url "$SETTING_URL" --body @- -o none
}

setting_is_right() {
  read_setting || return
  problem="Azure does not show the new setting."
  [[ $is_right == yes ]]
}
setting_is_off() {
  read_setting || return
  problem="Azure still shows the sign-in as on."
  [[ $is_on == no ]]
}

# ── the view from outside ──────────────────────────────────────────────

# One request without a sign-in. Sets $status, $target (of a redirect) and $body.
request() { # <path> [<options of curl>...]
  local path=$1 reply last
  shift
  reply=$(curl -q -sS --max-time 20 --path-as-is -A "$BROWSER" -H 'Accept: text/html,*/*' "$@" \
    -w '\n%{http_code} %{redirect_url}' "https://$host$path" 2>/dev/null)
  reply=${reply//$'\r'/}
  last=${reply##*$'\n'} body=${reply%$'\n'*}
  status=${last%% *} target=${last#* }
}

leads_to_sign_in() {
  [[ $status == 30[1237] ]] || return
  [[ $target == https://login.microsoftonline.com/* || $target == https://login.windows.net/* ||
    $target == "https://$host/.auth/login/aad"* ]]
}
is_closed() { [[ $status == 401 || $status == 403 ]] || leads_to_sign_in; }

# Sets $page.
look_at_page() {
  request /
  if [[ $status == 200 ]]; then page=open; elif is_closed; then page=closed; else page="not ready"; fi
}

# Sets $bot: what the app says about its bot.
look_at_bot() {
  request /api/messages
  case $status/${body//[[:space:]]/} in
    200/*'"configured":false'*) bot="without a bot" ;;
    200/*'"configured":true'*'"outboundAuth":"ok"'*) bot="bot is ready" ;;
    200/*'"configured":true'*'"outboundAuth":"failed"'*) bot="bot could not sign in" ;;
    *) bot="no clear answer" ;;
  esac
}

# Sets $refusals: the answers to two messages that the app itself refuses, one without a token and
# one with a made-up token of the kind that Teams sends. If App Service refused them, the answers
# would be different, and the bot would go silent in Teams.
look_at_refusals() {
  local activity='{"type":"typing","channelId":"msteams","serviceUrl":"https://smba.trafficmanager.net/teams/","conversation":{"id":"test","conversationType":"personal"}}'
  local now part token=""
  now=$(date +%s)
  for part in '{"alg":"RS256","typ":"JWT","kid":"self-made"}' \
    '{"iss":"https://api.botframework.com","aud":"made-up","serviceurl":"https://smba.trafficmanager.net/teams/","nbf":'$((now - 60))',"exp":'$((now + 600))'}' \
    "made-up signature, made-up signature, made-up signature"; do
    token+=.$(printf '%s' "$part" | base64 | tr -d '=\r\n' | tr '/+' '_-')
  done
  request /api/messages -H 'Content-Type: application/json' -d "$activity"
  refusals="$status ${body:0:40}, "
  request /api/messages -H 'Content-Type: application/json' -H "Authorization: Bearer ${token#.}" -d "$activity"
  refusals+="$status ${body:0:40}"
}

# A restart can also repair a bot that could not sign in. "off" does not look at the bot.
bot_is_fine() { [[ -z $bot_before || $bot == "$bot_before" || $bot == "bot is ready" ]]; }

# Waits until the pages are <closed> or <open> for STEADY seconds without a break, while the free
# addresses work as before. The server from before answers until the new one is ready.
wait_for() {
  local want=$1 begin=$SECONDS steady=$STEADY now health state last="" since=""
  while true; do
    look_at_page
    request /api/health
    health=$status
    look_at_bot
    now=$((SECONDS - begin))
    state="pages $page, /api/health $health, /api/messages: $bot"
    if [[ $state != "$last" ]]; then
      [[ -n $last || $page != "$want" ]] || steady=$QUIET
      printf '   %d:%02d  %s\n' $((now / 60)) $((now % 60)) "$state"
      last=$state since=""
    fi
    if [[ $page == "$want" && $health == 200 ]] && bot_is_fine; then
      since=${since:-$now}
      ((now - since < steady)) || return 0
    elif ((now >= LIMIT)); then
      problem="The app did not get ready within $((LIMIT / 60)) minutes. Last state: $state."
      return 1
    fi
    sleep "$PAUSE"
  done
}

# One line of the test. A server that is not ready gets a second and a third try.
test_line() { # <name> <function> [<arguments>...]
  local name=$1 try
  shift
  for try in 1 2 3; do
    if "$@"; then
      say "  ok      $name"
      return 0
    fi
    ((try == 3)) || sleep "$PAUSE"
  done
  say "  FAILED  $name (status $status)"
  return 1
}

page_asks_for_sign_in() {
  request "$1"
  leads_to_sign_in && return
  [[ $status == 401 ]] || return
  # Azure did not take this script for a browser. Then the sign-in address itself must work.
  request /.auth/login/aad
  leads_to_sign_in
}
closed_address() {
  request "$@"
  is_closed
}
# An unusual spelling of a free address may give an error page, but no other content.
opens_nothing() {
  request "$1"
  [[ $status != 200 && $status != 000 && $status != 5* ]]
}
health_answers() {
  request /api/health
  [[ $status == 200 && $body == *'"ok"'* ]]
}
bot_answers() {
  look_at_bot
  bot_is_fine
}
refusals_as_before() {
  look_at_refusals
  [[ $refusals == "$refusals_before" ]]
}

test_from_outside() {
  local failed=0 path
  for path in / /financial; do
    test_line "$path asks for the sign-in" page_asks_for_sign_in "$path" || failed=1
  done
  test_line "a PDF file is closed" closed_address /samples/fleming-island-f0677.pdf || failed=1
  # The body is empty, so the app would answer 400 and not ask the model.
  test_line "POST /api/agent is refused" closed_address /api/agent -H 'Content-Type: application/json' -d '{}' || failed=1
  test_line "GET /api/pair is refused" closed_address /api/pair || failed=1
  for path in '/api/health/../../financial' '/api/health%2f..%2f..%2ffinancial' '/api/messages/%2e%2e/%2e%2e/financial'; do
    test_line "$path opens nothing" opens_nothing "$path" || failed=1
  done
  test_line "/api/health answers" health_answers || failed=1
  test_line "GET /api/messages answers as before" bot_answers || failed=1
  test_line "POST /api/messages reaches the app as before" refusals_as_before || failed=1
  problem="The test from outside failed, see the lines with FAILED."
  return $failed
}

# ── check, on, off ─────────────────────────────────────────────────────

show_state() {
  say "Registration $REGISTRATION: $registration"
  [[ $registration == missing ]] || say "Service principal: $principal"
  [[ $principal != limited ]] || say "  Only assigned people can sign in, because somebody set 'assignment required'."
  ((passwords == 0)) || say "  It has $passwords password(s) or certificate(s). The sign-in does not need them."
  [[ $registration == missing || $on_for == "$web" ]] ||
    say "  The web app does not use it yet. Every member of the tenant can create one with this name, so check that you know its owner."
  if [[ $is_on == no ]]; then
    say "Sign-in of the web app: off"
  elif [[ $is_right == yes ]]; then
    say "Sign-in of the web app: on, all values are right"
  else
    say "Sign-in of the web app: on, but some values are different or were added"
  fi
}

go_back() {
  say "$not_on. $problem"
  if [[ $was_on == yes ]]; then
    say "The sign-in was on before this run, so it stays on. If people cannot work: bash infra/sign-in.sh off"
    summary
    exit 2
  fi
  say "Switching the sign-in off again."
  if write_setting false && patiently setting_is_off && wait_for open; then
    switched=back
    summary
    exit 1
  fi
  say "NOT CERTAIN. $problem"
  say "Run this in a few minutes: bash infra/sign-in.sh off"
  summary
  exit 2
}

switch_on() {
  local reason
  look_at_bot
  bot_before=$bot
  look_at_refusals
  refusals_before=$refusals
  [[ $bot != "no clear answer" && $refusals != *"000 "* ]] ||
    stop "/api/messages gives no clear answer. Wait until the app is ready. Nothing was changed."
  was_on=$is_on not_on="NOT ON"
  [[ $was_on == no ]] || not_on="NOT CORRECTED"
  show_state
  ((passwords == 0)) || stop "Whoever has the password or certificate could get in with it. Delete it in Microsoft Entra, then run this again. Nothing was changed."

  say "1 of 3: the registration in Microsoft Entra"
  prepare_registration && read_setting || {
    say "$not_on. $problem"
    summary
    exit 1
  }
  say "   it is right"

  say "2 of 3: the setting of the web app"
  if [[ $is_right == yes ]]; then
    say "   it is on already"
    # After a run that was stopped, the server from before can still answer.
    look_at_page
    [[ $page == closed ]] || wait_for closed
  else
    switched=on
    write_setting true || {
      reason=$problem
      if read_setting && [[ $is_on == "$was_on" ]]; then
        switched=no
        say "$not_on. $reason"
        [[ $was_on == no ]] || say "The sign-in is still on, with the values from before."
        summary
        exit 1
      fi
      problem=$reason
      go_back
    }
    patiently setting_is_right || go_back
    say "   written. Now the app restarts (about 2 minutes, at most $((LIMIT / 60)))"
    wait_for closed || go_back
  fi

  say "3 of 3: the test from outside, without a sign-in"
  if ! test_from_outside; then
    [[ $switched == no ]] || go_back
    say "NOT CERTAIN. $problem This run did not change the setting, so it stays on."
    summary
    exit 2
  fi

  say "ON. Only accounts of this tenant can open the web pages. Its guests are such accounts too."
  say "Apps of this tenant can get in with a token from Microsoft Entra. GitHub Actions does this for its test."
  summary
  say "Only a person can test the rest:"
  say "  - open https://$host in a browser, sign in and ask one question in the chat window"
  say "  - send one message to the bot in Teams"
}

switch_off() {
  bot_before=""
  if [[ $is_on == no ]]; then
    say "The sign-in is off already. Nothing was changed."
    return
  fi
  [[ -n $on_for ]] || stop "The setting names no registration, so this script did not write it. Switch it off in the Azure portal: $APP, Authentication. Nothing was changed."
  web=$on_for
  switched=off
  if ! write_setting false || ! patiently setting_is_off; then
    say "NOT CERTAIN. $problem"
    say "Look with: bash infra/sign-in.sh check"
    exit 2
  fi
  say "The setting is off. Now the app restarts (about 2 minutes, at most $((LIMIT / 60)))"
  wait_for open || {
    say "NOT CERTAIN. The setting is off, but the pages are not open yet. $problem"
    exit 2
  }
  say "OFF. Everybody can open the web pages now. The registration $REGISTRATION is still there."
}

[[ $# -eq 1 && $1 =~ ^(check|on|off)$ ]] || stop "Use one of the words check, on or off. The top of this file explains them."

read_azure
# "off" must also work when Microsoft Entra does not answer.
[[ $1 == off ]] || read_registration || stop "Azure did not show the registration. $problem"
read_setting || stop "Azure did not show the setting of the web app. $problem"
case $1 in
  check)
    show_state
    look_at_page
    look_at_bot
    say "From outside: pages $page, /api/messages: $bot"
    say "Nothing was changed."
    ;;
  on) switch_on ;;
  off) switch_off ;;
esac
