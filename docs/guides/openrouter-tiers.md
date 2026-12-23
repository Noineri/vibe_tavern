# OpenRouter routes, spend, and prompt cache

Use an API-key profile with OpenRouter's official `https://openrouter.ai/api/v1` endpoint and Chat Completions mode to use these controls in RP chat.
They do not change the routing of other providers.

## Choose a route for a model

1. Open **Provider Settings**, select the OpenRouter profile, and choose a model.
2. In **OpenRouter route**, leave **OpenRouter Auto** selected to let OpenRouter route requests as usual, or select a specific endpoint and tier.
3. If a saved route is unavailable, choose **Refresh routes**, select a different verified endpoint, or explicitly switch back to Auto.

A pin belongs to one model on one profile, independently of the sampler settings and of pins for other models.
A model that routes by itself, such as `openrouter/auto` or `openrouter/free`, does not offer exact endpoint selection.

**Standard** is the normal service tier (`default` in reported metadata); **Flex** can take longer and may have different prices.
A pin means the exact listed endpoint and tier, not just the provider name.
Vibe Tavern verifies the pin before sending and requests no fallback or tier upgrade.
When OpenRouter reports a Flex capacity refusal, Vibe Tavern can wait and retry on the same route; use the chat's cancel control to stop the wait.

The picker shows catalogue rates per million tokens, not the charge for a particular finished reply.
An absent price is not zero, and prices shown from the last successful lookup after a refresh failure are not live.

## Read spend and usage in Quota

Turn on **Show quota indicator** for the profile in Provider Settings if it is hidden.
The provider's **Quota** section shows your OpenRouter account balance using the key already saved in that profile.
Open **Provider quota** by the desktop composer, or tap **Model** by the mobile composer to see the same chat details.

| Row | What it means |
| --- | --- |
| OpenRouter balance | The account's available funds in USD, shown first even on an uncapped key. If a check fails, Quota distinguishes an unavailable balance from a last known amount and from a confirmed zero. |
| Key limit remaining | The remaining spending allowance of a key with a configured cap, not the account balance or this chat's spend. Uncapped keys have no limit row. |
| Free requests today | OpenRouter's current reported daily counter when available. Otherwise, **Sent by VT (local)** counts local dispatch attempts for the current key and UTC day, not successful replies or requests left. |
| Known spend for this chat | The sum of observed USD charges Vibe Tavern has recorded across this chat's branches. Unknown charges are counted separately, not priced from the catalogue. |
| Last reply charge, provider, tier | Evidence from the most recent foreground request with reported reply details in the selected branch. The provider and tier are what OpenRouter reported, not what the pin requested. An exact endpoint tag is not necessarily reported. |
| Cached / input tokens | Reported cache-read and input counts for that receipt, where both are present. A positive read count is not evidence of when the cache expires. |
| Cache lifetime | Vibe Tavern's estimate for the current selection based on cache-write and qualifying read evidence, not a deadline returned by OpenRouter. On a route with no provider expiry, the row can show a learned, approximate time pooled from earlier comparable requests on that route. |

A reported zero charge, an unknown charge, and a positive charge below display precision are distinct.
Amounts are rounded only for display.
A stopped or failed request may still have been billed if it reached the provider; missing usage is not proof of no charge.

## Enable prompt caching or warn before expiry

Open **Prompt cache** below the route selector.
On a route with verified explicit support, turn on **Cache prompt** and choose a supported lifetime if more than one is offered.
Supported Claude routes can cache a growing prompt prefix, including preceding conversation history, using OpenRouter's automatic breakpoint.
A longer Claude lifetime is offered only where the route supports it; supported explicit Gemini routes use a fixed five-minute lifetime.
Writes and reads can have different prices, and a lifetime change applies to the next write, not to an existing entry.

Implicit caching can report hits without a reliable lifetime.
Changing a route, credential, or prompt content can change which cache an answer uses.
Treat the timer as an estimate for an observed entry, not a guarantee that the next send will hit it.
**Unknown** means there is no usable estimate for this selection; **May have expired** means the estimate has elapsed.
On a route with no provider expiry, the learned estimate shows an approximate time pooled from earlier comparable requests, with the count and share it rests on in the row's tooltip.
A learned window reads **Unknown** once past — never **May have expired** — and stays **Unknown**, with its own tooltip, while the observations are still too sparse to promise a window.

**Warn before expiry** is separate from caching and warming.
For a matching estimate it shows one advisory per observed expiry in the open, visible RP chat during the final minute, even with Quota closed.
The warning and its countdown do not send a request to OpenRouter.

## Automatic warming

**Warm the cache** is off by default.
Choose a specific route and set the required **Warming time limit** (initially 30 minutes).
The **Spend limit** and **Max warming requests** are independent: leave either blank to remove that cap, or keep or edit the value already saved for the model.
The time window starts when the ordinary reply finishes; a warm request never resets the original time window or its budgets.

When Vibe Tavern can verify a cache entry whose expiry slides, warming can try to renew it shortly before the estimated deadline.
On compatible pinned routes without a reliable sliding deadline, Vibe Tavern can replay the same prepared text request on the exact route with `max_tokens: 1`.
The editable **Replay delay** defaults to **4 minutes 30 seconds** after the ordinary reply finishes, then starts again only after a compatible settled cache hit.
The delay is not a cache lifetime: a first replay does not require a prior hit on routes other than Gemini 4, and a new hit does not create a countdown on a route with unknown expiry.
A miss, an unusable or missing receipt, a limit, or the end of the eligible visible chat stops the series; there is no automatic retry after a warm failure.
Gemini 4 caches implicitly only, and an unread cache write there lives only minutes: a Gemini 4 warming series starts only when the ordinary reply's own receipt reports a cache hit.
A Gemini 4 reply that misses starts nothing, and no request leaves until something reports a hit; establishing the cache is the user's with **Warm now**.
Both kinds of warming can cost money without producing another chat message or changing the last reply in Quota.
Neither a hit nor a saving is guaranteed.
For BYOK, catalogue rates are an approximation used for the warming cost arithmetic.

The switch in desktop Quota and the mobile Model sheet edits the same saved per-model preference as Provider Settings.
Use either to turn it off without opening the provider editor; a successful OFF revokes warming for that model across tabs.
Leaving the chat or backgrounding the browser stops renewing visibility without changing the saved preference; changing between Chat and Sidechat does not leave the RP chat.

## Warm once from Quota

Choose **Warm now** in desktop Quota or the mobile **Model** sheet whenever the chat's request can be sent: a roleplay chat, an active OpenRouter profile with an API key, and a model.
No reply is needed — a chat where nothing was sent yet warms too — and attachments ride the way the generation carries them.
This consents to one paid request with the current prompt and `max_tokens: 1`; it adds no message to the chat.
On a pinned route the request goes to the pinned endpoint and tier with the cache markers the ordinary reply carries; under Auto it goes where OpenRouter routes the ordinary reply, with no endpoint named and no markers.
No previous request receipt or retained prepared prompt is required.
It does not turn on automatic warming, consume its local caps, or restart its time window.
The action can be unavailable while another request is running; switching routes or branches and editing the prompt invalidate stale actions.
When the warm is unavailable, or was not sent, Quota names the cause and what to do next.
After settlement, Quota offers a new action for a deliberate subsequent click when the current scope remains eligible.

Quota distinguishes a reported hit, a reported miss and an unknown result, and shows the charge when it is reported.
The request is metered as warming, separate from the last reply; it adds no chat message and does not invent an expiry or retry automatically.
If an observational automatic series is already running, a confirmed manual hit delays its next replay within its existing window, while a dispatched miss or unclear result stops that series.
**Warn before expiry** still makes no requests, and a manual action is not a guarantee of savings.

See the [API reference](../architecture/api-reference.md#openrouter-route-preferences-and-quota) for the distinction between preferences, catalogue data, and receipts.
