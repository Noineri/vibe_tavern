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
Open **Provider quota** by the desktop composer, or tap **Model** by the mobile composer to see the same chat details.

| Row | What it means |
| --- | --- |
| Key limit remaining | The last reported monetary allowance for this API key, not the account balance or this chat's spend. An uncapped key is not a free key. |
| Free requests today | OpenRouter's current reported daily counter when available. Otherwise, **Sent by VT (local)** counts local dispatch attempts for the current key and UTC day, not successful replies or requests left. |
| Known spend for this chat | The sum of observed USD charges Vibe Tavern has recorded across this chat's branches. Unknown charges are counted separately, not priced from the catalogue. |
| Last reply charge, provider, tier | Evidence from the most recent foreground request with reported reply details in the selected branch. The provider and tier are what OpenRouter reported, not what the pin requested. An exact endpoint tag is not necessarily reported. |
| Cached / input tokens | Reported cache-read and input counts for that receipt, where both are present. A positive read count is not evidence of when the cache expires. |
| Cache lifetime | Vibe Tavern's estimate for the current selection based on cache-write and qualifying read evidence, not a deadline returned by OpenRouter. |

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

**Warn before expiry** is separate from caching and warming.
For a matching estimate it shows one advisory per observed expiry in the open, visible RP chat during the final minute, even with Quota closed.
The warning and its countdown do not send a request to OpenRouter.

## Warming preference and quick OFF

**Warm the cache** is off by default.
The **Spend limit (USD)** and **Max wait (minutes)** fields start at suggestions of `$0.10` and `30` minutes; they are not charges.
Warming can extend a confirmed sliding entry near expiry with a paid request that does not create a chat message.
If there is no next turn, that request does not save anything.
The saved spend and time limits apply to the period after the last foreground reply: each warming request counts toward the same spend limit and does not restart the wait.
The attempt-count limit also applies to that episode; its default is 3, including when a saved count is absent.
An eligible visible chat dispatches warming near expiry under these limits when the required route and prefix evidence is available.
For BYOK, catalogue rates are an approximation used for the warming cost arithmetic.

The switch in desktop Quota and the mobile Model sheet edits the same saved per-model preference as Provider Settings.
Use either to turn it off without opening the provider editor; a successful OFF revokes warming for that model across tabs.
Leaving the chat or backgrounding the browser stops renewing visibility without changing the saved preference; changing between Chat and Sidechat does not leave the RP chat.

See the [API reference](../architecture/api-reference.md#openrouter-route-preferences-and-quota) for the distinction between preferences, catalogue data, and receipts.
