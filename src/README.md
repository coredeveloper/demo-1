# How the app is built

One Next.js app (App Router, React, TypeScript, Tailwind) serves the pages, the AI assistant and the Teams bot. It runs as one server in Azure App Service. There is no database: the demo data is in the code, and only the chat history is stored outside.

| Folder | Content |
|---|---|
| `app/(survey)/` | Pages for state surveys, with sidebar and header |
| `app/financial/` | Pages for financial insights ("AI Command Center"), with their own header and the chat window |
| `app/api/` | The addresses that programs call. See "API" |
| `app/fonts/` | The font files with their licences |
| `components/` | Parts of the pages |
| `lib/agent/` | The AI assistant: model, instructions, tools, memory, limits |
| `lib/teams/` | The Teams side: check of the token, sign-in of the bot, sending of answers. See [../teams/README.md](../teams/README.md) |
| `lib/financial/`, `lib/financial-data.json` | Logic and data of the financial pages |
| `lib/mock-*.ts` | Data of the survey pages |
| `instrumentation.ts`, `lib/warm-up.ts` | Sign in to storage and model before the server takes the first request |

## Pages for state surveys

A state survey is an inspection of a nursing home. The report is the form CMS-2567. It lists findings, each with a code (F-tag, for example F0880 for infection control) and a grade from A to L. J, K and L mean Immediate Jeopardy, the worst level. The facility answers with a Plan of Correction (POC).

| Page | What it shows |
|---|---|
| `/` | Key figures, open Immediate Jeopardy findings, frequent F-tags, latest surveys |
| `/surveys` | All surveys, newest first. The filters for status, severity, facility and F-tag are in the address |
| `/surveys/[id]` | One survey with four tabs: Summary, FHIR Bundle, Drafted POC, Original PDF |
| `/trends` | Table of F-tags by facility, share of each severity, a small chat with fixed answers |
| `/facilities` | Facilities, sorted by the weight of their findings |
| `/facilities/[id]` | History of one facility and its open findings with checklists |
| `/pipeline` | The way from the PDF to the POC in 4 steps. It is an animation of about 7 seconds with prepared data. Word download at the end |
| `/poc-review` | List of drafts to review: confirm, reject, work through the steps, Word download. The state is only in the browser |

The switch in the header changes the persona: a Regional Compliance Officer sees all facilities, two Directors of Nursing see one facility each. It changes `/surveys`, `/facilities` and `/poc-review`. The choice is not saved.

No page here calls the AI model. FHIR is a standard for health data. `lib/mock-fhir.ts` builds the FHIR data of a survey, and `lib/word-export.ts` builds the Word file in the browser.

## Pages for financial insights

| Page | What it shows |
|---|---|
| `/financial` | Command Center: summary, key figures, exceptions, trend, suggested actions. A click on "Operating Margin" opens the reasons (personas `exec`, `finance` and `facility`) |
| `/financial/insights` | Income figures, a tree of reasons for the change, unusual values |
| `/financial/survey-risk` | Survey findings by category, month and state |
| `/financial/alerts` | List of alerts |
| `/financial/platform` | How IT would run the platform: data, models, identity, audit log. The content is written by hand and is not live data |

Addresses under `/finance` lead to the same page under `/financial`. Some buttons, for example for exports, only show a message with "(demo)".

A persona decides which tabs and which part of the data are visible:

| Key | Who | Tabs |
|---|---|---|
| `exec` (default) | Executive Leader | all five |
| `finance` | Finance Leader, Maryland | Command Center, Insights, Alerts |
| `compliance` | Compliance Leader | Command Center, Survey Risk, Alerts, Platform |
| `reviewer` | Compliance Reviewer | Command Center, Survey Risk, Alerts |
| `facility` | Facility Administrator, Chesapeake | Command Center, Insights, Survey Risk, Alerts |
| `it` | IT / Data-AI Operations | Command Center, Alerts, Platform |

The address can choose the persona, for example `/financial?persona=finance`. The browser remembers the choice.

Personas are only a display in the browser. They protect nothing: everyone who is signed in can choose each of them, and the AI assistant always sees all demo data. The Microsoft sign-in is the only protection.

## Data

**Surveys** (`lib/mock-data.ts`): 5 facilities in Florida and Georgia, 30 surveys, 16 F-tags. A fixed start value creates the same surveys each time. The dates count back from today, so the demo always looks fresh. The server builds the data again on each new day (`currentSurveys()`).

- The five facilities have the names and towns of real nursing homes, and Fleming Island has its real address. All survey results in the data are invented. One finding text follows the sample report of Fleming Island.
- The newest survey of Fleming Island is written by hand. Its finding F0880 has the grade L.
- A POC is due 10 days after the survey.
- Two surveys have a PDF: the newest one of Fleming Island and the newest one of Lafayette. Both PDFs are real CMS-2567 reports. The one at Lafayette is the report of another nursing home. All other surveys show a placeholder.
- The steps of a POC come from templates in `lib/mock-poc.ts`, written by hand. The page, the API and the AI assistant use the same templates.

**Financial figures** (`lib/financial-data.json`): 180 locations in 6 states with 5 service lines, as of 2026-05-31. The figures are invented. The states and cities follow the real company. The pages read them only through `lib/financial/selectors.ts`. The texts of the personas and the stories about Maryland and Chesapeake are written by hand (`personas.ts`, `story.ts`, `alerts.ts`). `scripts/verify-financial-tieout.ts` checks that the figures add up.

The two sets do not belong together. They can be compared only by state.

## The AI assistant

One assistant answers on the web and in Teams (`lib/agent/agent.ts`). It uses the AI SDK. Its instructions (`system-prompt.ts`) allow only facts from its 12 tools, and it has to name the sources. If the tools have no answer, it has to say so. A POC is always a draft that needs a compliance review.

| Survey tools (`tools-survey.ts`) | Financial tools (`tools-financial.ts`) |
|---|---|
| `list_surveys`: surveys, newest first | `get_portfolio_summary`: totals of all locations |
| `search_surveys`: by F-tag, state, severity or due date | `get_state_summary`: figures by state |
| `get_survey`: one survey with all findings | `get_service_line_benchmarks`: figures by service line |
| `get_facility`: one facility and its surveys | `get_citation_taxonomy`: findings by category and trend |
| `survey_stats`: key figures and frequent F-tags | `get_location`: all figures of one location |
| `draft_poc`: draft of a POC from the templates | `search_locations`: filter and sort locations |

- **Model:** `gpt-5.4` through Azure AI Gateway (`model.ts`). One answer may take up to 8 steps. A step is one request to the model.
- **Charts:** on the web the assistant can send a chart. In Teams it sends text only.
- **Daily limit:** the app counts each request to the model (`budget.ts`). Today's limit is 250 a day, and a new day starts at 00:00 UTC. The gateway also stops at a dollar limit per day and per month. See [../infra/README.md](../infra/README.md).
- **Errors:** the user gets one clear sentence, for example that the daily limit is reached (`errors.ts`). The log has one line for each answer and one for each request to the model, without questions, answers or names. How to read it: [../infra/README.md](../infra/README.md#read-the-logs).

## Chat history and the link with Teams

`lib/agent/memory.ts` stores the last 20 messages of each chat in Azure Blob Storage, in the container `agent-memory`. The files hold the questions and answers as text. The names of these files are hashes, so they show no person. If the storage does not answer in 3 seconds, the assistant answers without the history.

Each browser has a random ID (`ph-web-user` in its local storage) and so its own chat. In Teams each user has one chat.

To use one chat in both places:

1. Open the chat window on a `/financial` page and choose **Pair with Teams**. It shows a code with 6 characters. The code works once and for 10 minutes.
2. Send `pair <code>` to the bot in Teams.
3. From then on, both use the chat of the web. The earlier chat in Teams is not copied. The link stores the name that the person has in Teams, and the chat window shows it.

Azure deletes codes after 1 day, chats and links after 30 days without a change, and counters after 60 days.

## API

Only `/api/health` and `/api/messages` are open. All other addresses need the Microsoft sign-in. Without it Azure sends a browser to the sign-in page and answers a program with 401. The app does not see the request.

| Address | What it does | Limits |
|---|---|---|
| `GET /api/health` | State and commit of the live version | |
| `POST /api/messages` | Messages for the bot. The app checks the token of each one | 20 messages in 10 minutes for each user, 256 KB |
| `GET /api/messages` | Shows if the bot is configured and can sign in | |
| `POST /api/agent` | A question to the assistant. The answer comes as a stream | 30 requests in 10 minutes for each IP address, 1 MB, 120 seconds. Only the last 20 messages count, each with up to 8,000 characters |
| `POST /api/pair` | Creates a code for the link with Teams | 10 in 10 minutes for each IP address, 16 KB |
| `GET /api/pair` | Shows if this browser is linked. Needs the header `x-web-id` | 300 in 10 minutes for each IP address |
| `POST /api/poc-draft` | Draft of a POC from the templates, without the model | 16 KB |

People in one office often have the same IP address. Then they share these limits.

`GET /api/agent` and `GET /api/poc-draft` show how to use them. Too many requests get status 429, a body that is too large gets 413.

`/api/poc-draft` needs one of `ftag`, `category` or `surveyId`:

```json
{ "ftag": "F0880", "facility": "Fleming Island" }
```

An unknown F-tag gets 404. A request without any of the three gets 400.

## Settings

Names and purpose only. Never write a value that is secret into this repository. `infra/main.json` writes all settings of the live app.

| Name | Purpose |
|---|---|
| `AI_BASE_URL`, `AI_TOKEN_SCOPE` | Address of the gateway, and for what the app asks a token |
| `AI_DEPLOYMENT` | Name of the model |
| `AI_MAX_OUTPUT_TOKENS`, `AI_REASONING_EFFORT` | Longest answer of one request, and how much the model thinks |
| `MODEL_CALLS_PER_DAY` | Daily limit of requests to the model. 0 refuses all |
| `AZURE_CLIENT_ID` | Which managed identity the app uses |
| `AZURE_STORAGE_ACCOUNT_URL`, `AZURE_STORAGE_CONTAINER` | Where the chat history is |
| `MEMORY_PATH_SALT` | Goes into the hashes of the file names. With a new value all old chats are lost |
| `BOT_CLIENT_ID`, `BOT_TENANT_ID` | The bot and its Microsoft directory |
| `HOSTNAME`, `WEBSITES_CONTAINER_STOP_TIME_LIMIT`, `SCM_DO_BUILD_DURING_DEPLOYMENT` | For the server in App Service |
| `AGENT_API_KEY` | Optional, not set. `/api/agent` then also needs this key |
| `BOT_CLIENT_SECRET` | Optional, not set. A password for the bot, only for a place without a managed identity |
| `NEXT_PUBLIC_TEAMS_INSTALL_URL` | Optional, not set. Read only by the build. With it the chat window shows a button to install the bot. The link is then public |

## Design

The colours are in `app/globals.css`. Use their names, not the values.

| Name | Value | Use |
|---|---|---|
| `--ph-primary` | `#0E5752` | Teal, main colour |
| `--ph-primary-dark` | `#0A403C` | Teal when the mouse is over it |
| `--ph-primary-soft` | `#E8F0EE` | Light background |
| `--ph-burgundy` | `#7B2D3F` | Accent and Immediate Jeopardy |
| `--ph-sage` | `#9FB8B0` | Quiet accent |
| `--ph-amber` | `#B8862B` | Warnings |
| `--ph-ink` | `#14171C` | Text |
| `--ph-gray-50` | `#FAFAF8` | Background of the page |

Fonts: Fraunces for headings, Public Sans for text, JetBrains Mono for code. The files are in `app/fonts/`, so no page loads a font from another server. All design rules are in `.cursor/rules/pruitthealth-design.mdc`.
