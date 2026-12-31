# Multi Attribution — Source of Truth · build and operations handover

Everything needed to run, change, deploy and debug the CLB XXIII Multi Attribution dashboard, plus the history that explains why several pieces look the way they do.

`README.md` is the five-minute version. This is the whole thing.

- **Live:** https://leadrecon.netlify.app (password gated)
- **Repo:** `github.com/Kishore180907/Test-Recon_dashboard`, branch `main`
- **Host:** Netlify project `leadrecon`, team `Test`, free plan
- **Store:** `clb-xxiii.myshopify.com`, timezone `America/New_York`

---

## 1. What it does

Splits store revenue three ways and lets you click into the orders behind each number.

| Bucket | Rule |
|---|---|
| **Ecommerce** | Not a draft order, no staff credit note. The customer served themselves, through any digital channel — Online Store, Shop app, StockX, Facebook & Instagram, Marketplace Connect, Shopify Mobile. See `ECOMMERCE_APPS` in `lib/classify.js`. **eBay is unconditional** — see below. |
| **Assisted** | A human moved the sale along — a staff credit note on the order, or a draft order whose customer journey shows a marketing or ad touchpoint. |
| **Draft** | A draft order where **both** touchpoints are Direct. Nobody's marketing brought them in; someone at the store wrote the order up. |

POS is excluded from all three and shown once as a reference figure. It is 90%+ of order volume and would drown everything else.

Any order in the drill-down can carry **notes** — written remarks and pasted screenshots, folded under its own row and never shared outside the dashboard. Section 12.

The **Budget** button works out what to spend next week on Meta and Google from the orders in the last seven complete days. Section 11.

Any filtered view can be **sent as a report** — right-click a tile and a stakeholder gets those exact numbers behind a link that needs no password. Section 10.

The bucket's internal key is still `online` throughout the API, the payload and the daily series — only the label changed. Renaming the key would break every stored payload and both test suites for no gain.

### Phone-written orders: how they reach the Ecommerce tile

Shopify reports a **"Shopify Mobile for iPhone"** sales channel: orders staff wrote up on a phone. In August 2026 that was **$56,636 across 17 orders**. When the Admin API returns those same orders, every field that could identify the device is empty or generic — verified against order #27790, a $12,500 example:

| Field | Value |
|---|---|
| `app.name` | `Draft Orders` (app id `1354745`, same as every draft) |
| `sourceName` | `shopify_draft_order` |
| `channelInformation` | `null` |
| `sourceIdentifier` | `null` |
| `publication` | `null` |
| `customAttributes` | `[]` |
| `tags` | `[]` |

So this cannot be derived from **order data** — only asked for. Adding `'shopify mobile'` to `ECOMMERCE_APPS` alone would never match, because no order carries that app name. The only order-data rule that catches these 17 is "app is Draft Orders", which is all 18 drafts.

**But ShopifyQL can name the channel per order.** `GROUP BY order_name, sales_channel` returns the channel for every individual order. `fetchOrderChannels()` builds an order → channel map, `runSync()` refreshes it every tick and caches it in Netlify Blobs, and `buildPayload()` stamps each order with its real `salesChannel` before classification. That is what lets `isMobileAppChannel()` run **before** the draft test in `bucketOf()`: a phone-written order lands in **Ecommerce** (or **Assisted**, if it carries a staff credit note) instead of **Draft**, matching how Shopify counts it.

The map is cached rather than fetched on demand because `/api/data` never calls Shopify — that is what guarantees it cannot time out. If the refresh fails the map keeps its previous value and bucketing falls back to the Admin API.

**Three tiles, not four.** Shopify Mobile is folded into Ecommerce, not shown separately, because Shopify counts it inside its own E-Commerce line. Every drill-down row names its origin: the Shopify channel on the first line, and a `device` label beneath it — **Shopify iPhone** for mobile-app orders, **Shopify desktop** for drafts written at a desk (`deviceLabel()` in `lib/classify.js`). Both feed the search box and the CSV export.

`/api/channels` remains as a diagnostic endpoint for reconciling against Shopify Analytics directly; the dashboard UI does not call it.

#### The mobile rule needs a real online touchpoint

Store rule, set 2026-09-28, prompted by order **#28082**: one touchpoint, source Direct, landing straight on `/checkouts/do/…`, converted through the invoice link. Nothing about it is ecommerce — the customer was sent a link and paid it. It sat in the Ecommerce tile purely because the staff member wrote the draft on a phone.

Shopify records the customer opening a staff-sent invoice as a **visit**, so "has a touchpoint" is not evidence of a journey. `hasOnlineTouchpoint()` asks for something better:

| Journey | Online? |
|---|---|
| A named source — Instagram, Google, a Klaviyo email, a referring site | **Yes** |
| A landing page that is not the invoice link — product, collection, home, search | **Yes** |
| Nothing but `/checkouts/do/…` or `shop.app/checkout/…/do/…` | No |
| No journey at all (`momentsCount` 0) | No |

`isMobileAppChannel()` is now gated on it. Fail the test and the order falls through to the ordinary draft rules — which means **Draft**, because a credit note never rescues a draft (draft attribution decides before the assisted test, the same reason a desk-written credited draft reads Draft). Phone-written drafts now behave exactly like desk-written ones unless the customer really did come through the site.

**Inference worth knowing.** Shopify exposes only the first and last visit, so a four-touchpoint journey with the invoice link at both ends could hide a browse in the middle. Store decision: treat it as Draft anyway — repeat opens of one invoice are not an online touchpoint. Two orders in the 90 days to 2026-09-28 turned on that ($3,205 of $150k). To require a fully visible journey instead, add a touchpoint-count test in `hasOnlineTouchpoint()`.

**Measured impact**, 50 Shopify Mobile orders in the 90 days to 2026-09-28, $149,949 net: **22 orders / $58,094 move to Draft** — $37,554 out of Ecommerce and $20,540 out of Assisted.

**This is a deliberate divergence from Shopify's own numbers.** Shopify's E-Commerce line still counts every Shopify Mobile order, so the Ecommerce tile now reads lower than `/api/channels` reports. That gap is the rule working, not a sync fault.

The link test is `/\/do\/[0-9a-z]{16,}/i`, which matches both the storefront invoice (`/checkouts/do/<token>/en-us`) and Shop Pay's (`shop.app/checkout/<shop id>/do/<token>/en-us/shoppay`). The token-length floor is what stops a collection or product handle containing "do" from matching.

### Online → store: the one POS sale that reaches a panel

> **SWITCHED OFF 2026-10-09**, at the store's request, as a temporary hold. Every in-store sale is back in the POS reference figure, the three tiles mean strictly non-POS revenue again, and the POS strip matches Shopify's POS channel total. Nothing was deleted — the rule, its tests and its fixtures are all still here.
>
> **To turn it back on:** set `ONLINE_TO_STORE=1` in Netlify's environment variables (no deploy — the flag is read on every call, so a cold start is enough), **then re-run `/api/backfill?restart=1`**. The backfill is not optional: see *Flipping the flag* at the end of this section.

Store rule, set 2026-09-29, from order **#28512**.

**The case.** A customer clicked a Google Shopping listing, landed on a Chrome Hearts bracelet page, gave their email to the Klaviyo popup at 8:48 PM, and the next afternoon walked into Fairfield Commons, where Jake rang up **$3,700** — their first ever order. Marketing found that customer and a staff member closed them, which is the definition of an **Assisted** sale here. It was landing in POS, where nothing is credited to anyone.

**Why the test is what it is.** Most POS customers do not exist until the moment they pay: staff key an email into the terminal and Shopify creates the record seconds before the order. In a 50-order sample from 1–4 September, **26 of 50** customer records were created less than an hour before the sale — order #27890's customer was created **fourteen seconds** before it. Those are walk-ins, and email capture at the till is not marketing's work.

So the signal is not "has a customer" or "is on the list". It is that the customer already existed, on an earlier day, before ever buying anything:

1. this is their **first** order, **and**
2. their customer record was created on an **earlier local day** than the sale

Both are needed. Drop (1) and every regular who ever shopped in store counts, crediting marketing with loyalty it did not create. Drop (2) and the till signups flood in — **21 of the 21** first-time POS buyers in that sample were created the same day, at the register.

**Store time, not UTC.** #28512's signup is 00:49 UTC — already the 29th in UTC, still the evening of the 28th in New York. Compared as raw timestamps it reads as a same-day till capture and the case the rule exists for is thrown away. `localDateOf()` on both sides; pinned by a test.

**What it catches.** Very little, by design: zero of those 50, and one of 50 from 22–25 September (#28373 — signed up the 18th, bought $921 on the 22nd). But both known cases are several times the ~$230 POS average, because someone who researches online and then travels to the store is shopping, not grabbing.

**Storage.** POS is collapsed to per-day totals and has no per-order rows, so a qualifying sale is stored **whole** in `m/<month>` like any other order and left out of `p/<month>`. `upsertOrders()` also **evicts** it from the day total if an earlier sync already put it there — nothing rebuilds history, so without that line the same money would sit in Assisted and in the POS figure forever. Pinned by a test that stores it the old way and re-syncs.

**What it costs.** The POS reference figure no longer matches Shopify's POS channel total; it is short by exactly these orders. The three tiles still sum to `totals.nonPosRevenue`, and `allRevenue` is still the true all-channels figure — nothing is double counted, the boundary simply moved.

In the drill-down these rows carry an **online → store** chip, read **POS** under Converted via, and show **In store** as the device.

#### Flipping the flag

`onlineToStoreEnabled()` in `lib/classify.js` reads `ONLINE_TO_STORE` on every call rather than capturing it at import, so the environment is the single source of truth and the test suite exercises both states in one run.

**Either direction requires a re-sync**, and the reason is the eviction. A promoted sale is deliberately removed from its POS day total so it is not counted once in Assisted and again in the POS figure. That means:

| Flag goes | Without a backfill |
|---|---|
| **on → off** | The sale is in no tile *and* no day total. The money vanishes until the sync writes it back |
| **off → on** | The sale is in a tile *and* still in its day total. The money is counted twice |

`/api/config` ships the flag as `onlineToStore` so the guide inside the dashboard describes what the dashboard is actually doing — the two paragraphs about online → store are hidden while the rule is off, rather than sending people hunting the Assisted tile for in-store sales that are not there.

Both directions are pinned by tests: *"switching the rule off strands the promoted sale until a re-sync"* and *"a re-sync puts it back in the POS totals"*.

### eBay is Ecommerce unconditionally

Store rule, set 2026-09-11: an eBay sale is an ecommerce sale, full stop. `isEbayChannel()` is tested in `bucketOf()` **above both the draft test and the assisted test**, so neither a staff credit note nor draft origin can move an eBay order out of Ecommerce. Only POS outranks it, and a POS sale cannot be an eBay sale.

That makes it stricter than the Shopify Mobile rule, which still yields to a credit note. The two are deliberately different:

| Signal on the order | Shopify Mobile | eBay |
|---|---|---|
| Nothing else | Ecommerce | Ecommerce |
| Staff credit note | **Assisted** | **Ecommerce** |
| Recorded as a draft | Ecommerce | Ecommerce |
| POS | POS | POS |

**How eBay actually arrives — verified against live orders #28113 and #28114 (2026-09-11).** eBay is **not a sales channel** on this store. The team writes the sale up by hand as a draft order against a customer account named **"Ebay"**. Every field that would normally identify a channel is empty:

| Field | Value |
|---|---|
| `sourceName` | `shopify_draft_order` — same as any other draft |
| `app.name` | `Draft Orders` |
| `channelInformation` | `null` |
| `publication` | `null` |
| `sourceIdentifier` | `null` |
| `tags` | `[]` |
| `note` | `null` |
| `customer.displayName` | **`Ebay`** — the only signal there is |

ShopifyQL is no help either: it reports these under the `Draft Orders` channel, so the order → channel map cannot separate them from a genuine desk-written draft.

So **`customerName` is the load-bearing field**, and `isEbayOrder()` tests it first. The five channel fields (`salesChannel`, `channelName`, `appName`, `channelHandle`, `sourceName`) are also tested — they cost nothing and would catch eBay arriving through a real channel later, via Marketplace Connect say, without another code change.

The match is a word-boundary `/\bebay\b/i`, so `Ebay`, `eBay Marketplace` and `Marketplace Connect - eBay` all hit while `Storebayside` does not.

**The first version of this rule got it wrong.** It tested only the channel fields, on the assumption eBay would arrive through Marketplace Connect. It shipped, and the live eBay orders kept landing in Draft, because nothing about them mentions eBay except the customer name.

Fixture order `#27420` covers this end to end: a draft carrying "Credit to Erik" that must still land in Ecommerce.

### Sell-through by brand

The only part of this dashboard that reads **inventory** rather than orders. Stock on hand is simply not in the order stream — no amount of order history says what is still in the warehouse — so this comes from Shopify's `inventory` dataset over ShopifyQL, grouped by `product_vendor`.

**Two sell-through numbers, kept apart on purpose.** Shopify computes it over whatever window you ask for:

```
units sold in window / (units sold in window + units still on hand)
```

The window does a lot of work in that formula. Measured over 30 days against roughly 6,000 units of standing stock, this store's *best* brand came out at 29.8% and most sat between 6% and 9%. Nothing was wrong — a month of sales is just small next to the shelf.

The benchmark bands people quote (80%+ excellent, 60–80% healthy, 40–50% the luxury norm, under 40% trouble) were written for the whole life of the stock, not a rolling month. Graded against a 30-day number they condemn every brand in the building. So the panel fetches both:

| | What it answers | Graded? |
|---|---|---|
| **Lifetime** (no date bounds) | Has this brand sold through what we bought? | Yes — this is what the bands judge |
| **Window** (30/60/90 day) | Is it moving *now*? | **No, deliberately** |

`bandFor()` in `lib/sellthrough.js` owns the thresholds; `STR_BANDS` is the single definition the UI and the tests share.

**The money column matters more than the rate.** `capitalOnHand` is the retail value of what has not sold. Chrome Hearts posts a respectable 68.8% lifetime and still has **$1.69M** sitting at 348 days of stock; Louis Vuitton has $1.46M at 496 days. The percentage alone hides that entirely, which is why brands are ranked by capital rather than by rate.

**Flags name combinations, not advice.** Each one is a condition only visible when two numbers are read together — stranded capital, slow moving, high returns, clearing fast. What to do about it is left to the reader by request. Thresholds are the exported constants at the bottom of `lib/sellthrough.js`.

Returns are measured in **money, not units**: ShopifyQL's inventory dataset has no returned-quantity column and its sales dataset has no item-quantity column grouped by vendor, so the rate is `sales_reversals / gross_sales`. Chrome Hearts runs 12.1% — the "false positive" case where an item sells fast and comes straight back.

`/api/sellthrough` is **cached in Blobs** with a one-hour TTL (`SELLTHROUGH_TTL_MS`). The panel costs five ShopifyQL queries to build and the analytics endpoint rate-limits hard; the queries run sequentially for the same reason. `?refresh=1` forces a rebuild, and if Shopify is unreachable the endpoint serves the stale report and says so rather than failing. Like `/api/channels`, it is kept out of `/api/data` so the dashboard renders whether or not inventory is reachable.

A blank `product_vendor` is a real group — it had $10k of net sales — so it is labelled "No brand set" rather than dropped.

#### Comparison window, channel units and charts

The bar under the totals picks **Range** (30d/60d/90d fill it; typed dates make it custom) and **Compare to** (the same `comparisonRange()` modes as the page header). Each range is one call to `/api/sellthrough-range?start=&end=` (`lib/sellrange.js`, `netlify/functions/sellrange.mjs`): three ShopifyQL queries, run in sequence — inventory by vendor for the range, `net_items_sold` by vendor and `sales_channel`, and a `TIMESERIES day` inventory series by vendor. Ranges are capped at 92 days (`MAX_RANGE_DAYS`) to keep the daily query inside the 26s timeout. The last six ranges asked for are cached together under one Blobs key (`sellrange`), one-hour TTL, stale served on error.

- **Range / Compare columns** — window sell-through for each range; Compare shows the change in percentage points.
- **Units sold in range: Online / Draft / POS** — `Point of Sale` is POS, `Draft Orders` is Draft, every other channel is Online (same rule as the Ecommerce bucket in `lib/classify.js`). Correction to the note above: the sales dataset *does* group `net_items_sold` by vendor (verified live 2026-12-20); returns are still money-based.
- **Line chart** — one brand or All brands, day 1..N of both ranges on one axis. Sell-through % is cumulative within the range (sold so far ÷ sold so far + on hand at close), so its last point equals the Range column. Units sold mode plots daily units.
- **Heatmap** — top 20 brands by units sold in the range (search filters it), one cell per day, square-root colour scale. Rows stay fixed when flipped to the comparison range. Clicking a brand name charts it in the line chart.

#### Clicking a brand: thirteen weeks

A percentage cannot say which direction a brand is going, and that is usually the real question. A brand at 40% clearing thirty units a week needs nothing done to it; a brand at 40% that has not moved since July needs a markdown. So clicking any row expands a chart directly beneath it — `lib/brandtrend.js`, served by `/api/brand-trend`.

**Two axes, on purpose.** Units sold per week is a number in the tens; units still on hand is a number in the hundreds. On a single scale the sold line lies flat on the floor and says nothing. Sold reads off the **left** axis, stock off the **right**, each axis tinted to its own series. The stock line is dashed and sits behind — context for the solid line, not a competing claim. A Revenue toggle swaps net sales in for units on the left axis; stock stays put as the backdrop.

The right axis is **zero-based**, which is why Chrome Hearts' stock line looks nearly flat: it moved from 684 to 590 units across a quarter in which 206 units sold. That flatness is the finding, not a rendering problem — zooming the axis to 590–684 would dramatise a 14% drawdown into a cliff. The exact figure is spelled out in the subtitle instead.

Two ShopifyQL queries per brand, cached in Blobs one key per brand (`TREND_TTL_MS`, one hour). Fetched **on click** rather than with the panel: 255 brands would mean 500 queries up front to serve the handful anyone opens. The requested `end` date lives inside the record rather than in the key — putting it in the key would mint a fresh blob every day and nothing would ever delete them.

**The vendor name reaches a ShopifyQL string literal**, which makes this the one place in the app where user-controlled text meets a query language. `escapeVendor()` doubles single quotes and refuses anything carrying a backslash, a double quote, a newline or a control character. A brand nobody can chart is a far smaller problem than a query somebody else gets to finish writing. The blank-vendor group cannot be charted at all — `product_vendor = ''` matches nothing in ShopifyQL — so it says so rather than drawing a flat line at zero that reads as "this brand is dead".

#### Clicking the health: the lifetime line

The percentage and band word in the **Lifetime** column are their own control. Clicking them lifts that brand out of the table into a transparent panel over it — transparent on purpose, so the row the number came from stays readable behind the glass and the line is never separated from the figure it belongs to. Clicking anywhere else in the row still folds out the thirteen-week units chart underneath; the two do not fire together.

**The line is the running lifetime rate, not Shopify's weekly one.** That choice is the whole design:

> Shopify reports a `sell_through_rate` per week, and it is a *window* figure — one week's sales against the entire standing shelf. Over thirty days this store's best brand came out at 29.8% and most sat between 6% and 9%; over a single week it is lower again. Drawing that and heat-colouring it with the 80/60/40 bands would paint every brand in the building solid red and say nothing at all.

So `runningLifetime()` in `lib/sellthrough.js` reconstructs the gradeable figure — what the brand's lifetime sell-through *was* at the end of each week:

```
soldToDate(w) = lifetime sold − everything sold in the weeks after w
rate(w)       = soldToDate(w) / (soldToDate(w) + onHand(w))
```

It is not an approximation. `onHand` is the real ending inventory for that week, so stock taken in mid-quarter raises the denominator on the week it actually arrived. The **last point is the brand's current lifetime rate** — the number printed in the cell that opened the chart — and the selftest pins that, because a chart contradicting the row it came from is worse than no chart.

A running total that goes negative means the lifetime figure and the weekly series disagree; that week reports **missing**, not zero. `bandFor()` already refuses to grade a brand it has no rate for, and a fabricated 0% would be graded *Below benchmark* — a claim about the brand invented out of a gap in the data.

**The heat.** One SVG gradient stop per point, each in its own band's colour, so the stroke changes hue exactly where the rate crosses a threshold rather than at some midpoint between samples. The four thresholds are also drawn as dashed guides in their own colours and labelled, so the grade never rests on hue alone. The y-axis is always the full 0–100%: zooming to a brand's own range would make one sitting flat at 12% look like one climbing steeply, and position against a fixed benchmark is the entire point.

**A fall has two causes and only one is bad news.** A lifetime rate drops when a brand stops selling *or* when it takes delivery, and both look identical. Louis Vuitton sits at 82% for twelve weeks and then reads 36.7% — because 767 units landed. The panel names the biggest intake of the quarter rather than leaving it for whoever thinks to hover a dot. Worded by position: a mid-quarter jump is stated plainly as stock arriving, while a jump at the **final** point is only ever described as the shelf being bigger — that point's on-hand is the live figure from the sell-through report rather than that week's ending inventory, so a jump there is as likely to be the gap between two readings as a delivery.

Computed in `netlify/functions/brandtrend.mjs` rather than inside `fetchBrandTrend`, deliberately: the lifetime anchor comes from the sell-through report, which has its own cache and TTL. Folding it into the cached trend would pin the line to whatever the lifetime figure was when that brand's chart was first opened, and an hour later it would no longer land on the number in the row. No extra Shopify calls either way — the weekly rate was already being fetched.

### Date ranges and comparisons

Added 2026-10-02, matching Shopify's own controls. The arithmetic lives in `public/ranges.js` — a module rather than inline script, so the test suite imports the same code the page runs instead of a copy of it.

**Period to date** — Week, Month, Quarter, Year. Weeks start **Monday**, confirmed against this store's own ShopifyQL output, where every `TIMESERIES week` bucket lands on a Monday; `WEEK_STARTS_ON` is the single constant to change for a Sunday store. Everything is calendar arithmetic on `YYYY-MM-DD` strings parsed at UTC midnight — never a `Date` in the viewer's timezone, or a dashboard opened in Los Angeles would compute a different "month to date" than the same store opened in New York.

**Comparisons** — No comparison, Previous period, Previous year, Previous year (match day of week), Custom.

| Mode | Window |
|---|---|
| Previous period | The same number of days, ending the day before this range starts. Not "last calendar month" — a 9-day range compares against the 9 days before it |
| Previous year | Same calendar dates, one year back. 29 February folds to the 28th rather than rolling into March |
| Previous year (match day of week) | Back 364 days — exactly 52 weeks, so a Saturday compares against a Saturday. For retail that matters more than the date |

The comparison is a **second `/api/data` call**, diffed in the browser. Changing the comparison re-reads only the compared window; the range on screen is already loaded. `loadComparison()` never throws — a comparison is an extra, and the three tiles must render the range the person actually asked for even if it fails.

**A partly-stored comparison is refused outright**, not quietly shortened. Comparing a full month against eleven stored days of it would report the missing twenty as a collapse in trade — a worse lie than showing nothing. The main range *is* clamped, because a shortened Year to date is still a useful answer as long as the page says what it clamped to.

Availability is re-evaluated on every range change, not decided once at startup: with 430 days stored, "previous year" works for a week in October and does not for a 90-day window, which reaches back fifteen months. Judging it once by the longest preset would hide a comparison that works perfectly for the range on screen.

Deltas carry direction by **arrow and sign**, never colour alone. A zero baseline prints the absolute change instead of a percentage — dividing by it would report an infinite rise the first time a bucket takes any money.

### Reconciling against Shopify Analytics

The tiles sum `netPaymentSet` — cash actually collected, after refunds. Shopify's `net_sales` is gross minus discounts minus returns, *before* shipping and tax, and counts unpaid draft invoices at full value. The two will not match, and the gap is roughly the size of your open drafts.

Shopify's "E-Commerce" line is Online Store + Shop + StockX + Facebook & Instagram + Marketplace Connect + Shopify Mobile for iPhone. **Draft Orders is its own channel and sits outside it** — including drafts gives $166,241.71 rather than the $108,124.65 the admin reports. `NON_ECOMMERCE_CHANNELS` in `lib/shopify.js` encodes that.

`/api/channels` is deliberately separate from `/api/data`. That endpoint reads storage only and never calls Shopify, which is what guarantees it cannot time out; the channel report does call Shopify, so it is kept off the render path entirely.

Each order carries first click, last click, traffic source, how it converted, the campaign, and whether Meta was billing for that campaign at the time.

**This is near-real-time, not live.** The header states how old the data is. **Refresh now** pulls immediately.

### The rule that took the most iteration

Draft and Assisted overlap heavily — most draft orders carry a staff credit note, so a naive rule puts nearly every draft in Assisted and empties the Draft tile. The store's actual question is *who created the demand*, so the split is attribution:

> A draft order keeps the Draft credit only when both touchpoints are Direct. If either touchpoint came from a marketing or ad platform, the sale was marketing-influenced and belongs in Assisted.

An order with no journey data at all counts as neutral and stays in Draft — Shopify simply never resolved a source, which is not evidence of marketing. `DRAFT_ATTRIBUTION_RULE.neutralSources` in `lib/classify.js` is where that judgement lives; drop `'no journey data'` from the list to flip it.

---

## 2. Architecture

The browser never talks to Shopify or Meta. Three jobs with very different time budgets do:

```
                    ┌──────────────────────────────────────────┐
   Shopify Admin ──▶│  backfill-background   up to 15 min      │
   GraphQL          │  one-time 430-day seed, checkpointed │──┐
                    └──────────────────────────────────────────┘  │
                    ┌──────────────────────────────────────────┐  │
   Shopify + Meta ─▶│  scheduled-sync        every 15 min, 30s │──┤
                    │  only what changed since the watermark   │  │
                    └──────────────────────────────────────────┘  │
                                                                  ▼
                                                        ┌───────────────────┐
                                                        │  Netlify Blobs    │
                                                        │  orders / ads /   │
                                                        │  meta             │
                                                        └───────────────────┘
                                                                  │
                    ┌──────────────────────────────────────────┐  │
   Browser ────────▶│  data                  ~200 ms           │◀─┘
                    │  reads blobs, classifies, aggregates     │
                    │  NEVER calls Shopify                     │
                    └──────────────────────────────────────────┘
```

That split is the whole trick. Netlify has no always-on server and caps regular functions at 10 seconds. Fetching 90 days of orders takes minutes, so it happens on a schedule inside a background function's 15-minute budget, and the read path the browser hits is a blob fetch that cannot time out.

### Storage layout

Netlify Blobs, which survives deploys and cold starts. Three stores:

```
orders   m/<YYYY-MM>   { orderId: order }                    non-POS orders, in full
orders   p/<YYYY-MM>   { YYYY-MM-DD: {entries,orders,revenue} }  POS, collapsed to day totals
ads      a/<YYYY-MM>   { "<date>|<campaignId>": insightRow } Meta campaign-days
meta     watermark     last successful sync + what it did
meta     backfill      cursor, page count, progress
meta     lock          stops a cron tick and a manual refresh overlapping
meta     shopify-token cached client-credentials token + expiry
```

Month sharding keeps each read-modify-write small enough to finish inside a function's budget. A 90-day window touches at most four shards; the full 430-day window touches fifteen.

POS orders are keyed by order id inside each day bucket and the day total is re-derived on every write, so re-syncing the same order updates its amount instead of double-counting it.

**`meta` here means metadata, not Meta the advertiser.** The ad data lives in `ads`. The names predate the Meta integration and renaming the store would orphan everything already written under it.

### Two rules that are load-bearing

Both were learned in production and both have a comment in the source saying so. Do not undo either without reading section 8.

1. **Every blob read uses strong consistency.** Eventually-consistent reads broke a read-modify-write and silently dropped 19 days of orders.
2. **The Blobs store handle is rebuilt on every call, never cached at module scope.** A cached handle closes over an auth token that expires while a warm container keeps reusing it.

---

## 3. Every file

```
public/index.html                          the entire dashboard — markup, CSS, JS, guide
public/ranges.js                           period-to-date and comparison windows
public/viewstate.js                        the view encoded into the URL hash
public/guide/*.png                         six screenshots the in-page guide uses
public/favicon.svg

netlify/edge-functions/gate.js             password gate, runs in front of everything
netlify/functions/data.mjs                 GET  /api/data      read + classify + aggregate
netlify/functions/budget.mjs               GET  /api/budget    next week's Meta and Google spend
netlify/functions/notes.mjs                /api/notes          read, write and delete order notes
netlify/functions/noteimage.mjs            /api/note-image     store and serve a note's screenshots
netlify/functions/report.mjs               POST /api/report    freeze a view, list, revoke
netlify/functions/reportview.mjs           GET  /r/<id>        the public report page
netlify/functions/appconfig.mjs            GET  /api/config    rules and defaults for the UI
netlify/functions/status.mjs               GET  /api/status    sync + backfill health
netlify/functions/sync-now.mjs             POST /api/sync-now  the Refresh now button
netlify/functions/scheduled-sync.mjs       cron, every 15 minutes
netlify/functions/backfill-background.mjs  POST /api/backfill  one-time 430-day seed
netlify/functions/login.mjs                POST /api/login

lib/classify.js      ← THE ONLY FILE TO EDIT TO CHANGE BUCKETING
lib/payload.js       stored orders → the JSON the dashboard renders; the Meta join
lib/budget.js        touchpoint classification, attribution split, budget recommendation
lib/notes.js         internal notes and screenshots, per order — NEVER imported by report.js
lib/snapshot.js      reads one range out of storage and shapes it — used by BOTH
                     /api/data and a shared report, so they cannot drift
lib/report.js        frozen findings: snapshot, 128-bit id, save, read, revoke
lib/reportpage.js    one stored report → a self-contained HTML page, no JS
lib/repo.js          storage layout, month shards, watermark, lock
lib/blobs.js         Netlify Blobs in production, ./.blobs on disk locally
lib/shopify.js       Admin GraphQL client, order normalisation
lib/meta.js          Meta Graph API client and the campaign join key
lib/token.js         Shopify credentials — static token or client-credentials exchange
lib/sync.js          incremental sync, coverage window, the Meta pass
lib/auth.js          session cookie signing (Web Crypto, runs in Node and Deno)
lib/timezone.js      store-local dates — every date in the app is New York, not UTC

fixtures/sample-orders.js   34 real non-POS orders + 6 POS, Aug 11–17
fixtures/sample-meta.js     matching Meta campaign-days, in raw Graph API shape

scripts/selftest.js         436 unit checks, no credentials needed
scripts/smoke.js            32 end-to-end checks against the real handlers
scripts/dev-server.js       runs the real function handlers locally against ./.blobs
scripts/capture-guide.mjs   regenerates the guide screenshots

netlify.toml         build, function timeouts, the cron, security headers
.env.example         every variable, documented
```

### Where to make common changes

| Want to change | Edit |
|---|---|
| What counts as Assisted or Draft | `lib/classify.js` — nothing else reads those rules |
| How far back the dashboard can look | `COVERAGE_DAYS` env var, then re-run the backfill |
| Sync frequency | `netlify.toml` `[functions."scheduled-sync"] schedule` **and** `SYNC_INTERVAL_MINUTES` (the header label) |
| A column in the order table | `public/index.html` `renderTable()`, and `slim()` in `lib/payload.js` to supply the field |
| The in-page guide | the `<section>` blocks inside `#guide-body` in `public/index.html` |
| What a shared report shows | `lib/reportpage.js` for the page, `lib/report.js` for what is frozen into it |
| What counts as a paid click | `classifyTouch()` in `lib/budget.js` — nothing else decides it |
| Note limits — size, count, image types | the exported constants at the top of `lib/notes.js` |
| The benchmark bands, and the health chart's line | `STR_BANDS` and `runningLifetime()` in `lib/sellthrough.js` |
| How a budget is recommended | `recommend()` in `lib/budget.js`, plus the `BUDGET_*` environment variables |
| What a shared link carries | `public/viewstate.js` — both the dashboard and the report's live link use it |
| Guide screenshots | `npm run guide:capture` against a local dev server |

---

## 4. Environment variables

Set in **Netlify → Site configuration → Environment variables**. Never in the repo — `.gitignore` excludes `.env`, and secrets are read server-side only and never reach the browser.

### Currently set

| Variable | Purpose |
|---|---|
| `SHOPIFY_SHOP` | `clb-xxiii.myshopify.com` — the permanent myshopify domain, not `clb23.com` |
| `SHOPIFY_CLIENT_ID` | Dev Dashboard app client id |
| `SHOPIFY_CLIENT_SECRET` | exchanged for a ~24h token the app refreshes itself |
| `DASHBOARD_PASSWORD` | the shared login password |
| `SESSION_SECRET` | any long random string; changing it signs everyone out |
| `ADMIN_KEY` | lets the backfill re-invoke itself past the edge gate |

### Not set — code defaults apply

`COVERAGE_DAYS` 430 · `SYNC_INTERVAL_MINUTES` 15 · `STORE_TIMEZONE` America/New_York · `SHOPIFY_API_VERSION` 2026-07 · `BACKFILL_PAGE_SIZE` 100

### Budget report — all optional, all with defaults

| Variable | Default | What it changes |
|---|---|---|
| `BUDGET_TARGET_ROAS_META` | `4` | The return the Meta recommendation is sized to |
| `BUDGET_TARGET_ROAS_GOOGLE` | `4` | The same for Google |
| `BUDGET_MAX_WEEKLY_CHANGE` | `0.3` | How far a weekly budget may move in one step, up or down |
| `GOOGLE_ADS_WEEKLY_SPEND` | *unset* | What is currently being spent on Google per week. There is no Google Ads connector here, so this is the only way the report can know. Left unset the Google tile says **not connected** and recommends from the target alone — it never assumes zero |

### Meta Ads — not set yet, required for the campaign panel

| Variable | Value |
|---|---|
| `META_ACCESS_TOKEN` | a system-user token with `ads_read`, expiry Never |
| `META_AD_ACCOUNT_ID` | `785918962523487` (CLB XXIII) |

To create the token: business.facebook.com → Business settings → Users → System users → Add. Assign assets → Ad accounts → `785918962523487` with *View performance*. Generate token, scope `ads_read`, expiry Never.

Until both are set the campaign panel hides itself, `/api/status` reports `metaAds.credentials: "none"`, and every other number is unaffected.

> **Netlify only picks up environment changes on a new deploy.** Adding a variable does nothing until you redeploy. This catches everyone.

### Shopify credentials — two routes, and why we're on the second

`lib/token.js` picks automatically:

- `SHOPIFY_ADMIN_TOKEN` set → used as-is. A permanent `shpat_…` token from an admin-created custom app. Simpler, but **Shopify stopped allowing new custom apps to be created as of 1 January 2026**, which closed this route off for us.
- `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` → exchanged for a token via the client-credentials grant. Shopify issues roughly 24-hour tokens, so the app caches one in the `meta` store with its expiry and refreshes ten minutes before it lapses. Every function shares that cache, so it is fetched about once a day rather than once per invocation.

Scopes needed: `read_orders`, `read_all_orders` (required for anything older than 60 days), `read_draft_orders`, `read_customers`. `read_users` is deliberately **not** requested — it would give Shopify's `staffMember` field, but staff credit is read from order notes instead.

The client-credentials grant only issues tokens for an app that is **installed on the store**. An app with zero installs returns `400 Oauth error app_not_installed`, and installing it needs store-owner permission — a staff account gets "Ask the store owner to install this app".

---

## 5. Deploying

### The pipeline

Push to `main` → Netlify builds from base directory `app 2` → publishes to `leadrecon.netlify.app`. There is no build step worth the name: the build command is `echo`, and all Netlify really does is bundle seven functions and one edge function with esbuild. About 18 seconds end to end.

### Netlify build settings

| Setting | Value |
|---|---|
| Base directory | `app 2` |
| Functions directory | `app 2/netlify/functions` |
| Build command | from `netlify.toml` — `echo 'static site — functions build themselves'` |
| Publish directory | from `netlify.toml` — `public`, resolved to `app 2/public` |
| Auto publishing | on |

### Standing up a fresh copy

1. Push the repo to GitHub.
2. Netlify → **Add new site → Import an existing project** → pick the repo. Build settings come from `netlify.toml`.
3. Set the environment variables from section 4.
4. Open the site, sign in, click **Run backfill** — or
   `curl -X POST https://<site>.netlify.app/api/backfill -H "x-admin-key: $ADMIN_KEY"`.
   A 430-day seed is roughly 100 pages — about ten minutes. It checkpoints its cursor after every page and re-invokes itself before its time budget runs out, so it resumes rather than restarting; the page picks up progress on its own.
5. The 15-minute cron takes over.

To re-seed from scratch later: `POST /api/backfill?restart=1`.

### Checking a deploy worked

- Header reads **updated just now**
- The three tiles sum exactly to **Non-POS revenue** in the strip below them
- Spot-check one order number against Shopify admin
- `/api/status` → `ready: true`, `credentials` not `"none"`

### Two deploy traps already hit

**Builds always run — on purpose.** `netlify.toml` sets `ignore = "/bin/false"`. Netlify normally skips a build when nothing changed inside the base directory, but it decides that with a `git diff` against the base directory, and this base directory is named `app 2`. The space breaks the match, so the diff found nothing and Netlify cancelled **every push for two days** with *"no content change"* while the site quietly kept serving a commit from 21 August. GitHub showed the fixes merged; none of them were live. Exiting non-zero tells Netlify never to skip. The build is a two-second echo, so nothing is lost by always running it — but see section 7, because it does mean every push costs a deploy.

**Renaming `app 2` is the real fix.** The folder is named that because of a macOS duplicate-rename. Rename it, clear the base directory setting to match, and the `ignore` line can come out.

---

## 6. Running it day to day

### Endpoints

| Route | Method | What it does |
|---|---|---|
| `/api/data?start=&end=&exclusive=` | GET | The dashboard payload. Reads storage only. |
| `/api/status` | GET | Sync age, backfill state, credential mode. |
| `/api/config` | GET | Rules and defaults the UI renders. |
| `/api/sync-now` | POST | Refresh now. 26-second timeout. |
| `/api/backfill?restart=1` | POST | Re-seed. Background function, needs `x-admin-key`. |
| `/api/budget?end=` | GET | Next week's Meta and Google spend, from the last 7 complete days. Reads storage only. |
| `/api/notes?order=` · `?index=1` | GET POST PATCH DELETE | Internal notes on an order. Never leaves the dashboard. |
| `/api/note-image?id=` | GET POST | A note's screenshots. Gated like everything else. |
| `/api/login` | POST | Issues the session cookie. |

### Access

An edge function gates `/*`. No valid cookie means the login screen for a page request and `401 JSON` for an API request. Sessions are signed with HMAC over `SESSION_SECRET` using Web Crypto, which is why the same code runs in both the Node functions and the Deno edge runtime. If `DASHBOARD_PASSWORD` is missing the gate refuses everything rather than failing open.

### Local development

```bash
npm install

npm run check          # 55 unit checks, no credentials
npm run smoke          # 32 end-to-end checks against the real handlers

MOCK_DATA=1 npm run dev:local     # fixture data at localhost:8787
npm run dev:local                 # real Shopify, needs .env
```

`dev:local` runs the same handlers Netlify runs, backed by `./.blobs` on disk. No Netlify CLI, no cloud setup, no credentials. `MOCK_DATA=1` also serves the Meta fixture, so the campaign join works offline.

Run both suites before every push. They catch the two regressions that have actually happened here — stale-read data loss and bucket misclassification — and they cost nothing.

---

## 7. Cost

Netlify free plan: **300 credits/month**. The only thing that meaningfully consumes them is deploys.

Measured on this project, billing period 30 July – 29 August:

| | |
|---|---|
| Production deploys | 17 deploys · **255 credits** |
| Web requests | 433 requests · 0.1 |
| Compute (functions, including the cron) | 0.5 |
| Bandwidth | <1 |

**A deploy costs about 15 credits, flat.** An 18-second build costs the same as a five-minute one — it is per deploy, not per second. Everything the dashboard does while running — the sync, page loads, blob storage — came to 0.6 credits in a month. Running it is effectively free; the entire bill is development churn.

Two consequences:

- **Turning off auto publishing saves nothing.** Locking a site stops a build going *live*; the build still runs and still bills.
- **Batch your pushes.** Cancelled builds appear not to bill, but every real one does. Committing four files in four commits costs four times what one commit costs.

The single biggest saving available: work from a real local clone instead of GitHub's web uploader. The web uploader commits one directory at a time, which is why one afternoon's work became thirteen deploys.

---

## 8. Things that broke, and why the fix looks like that

Read this before "simplifying" anything in the list.

**Stale reads silently deleted 19 days of orders.** The backfill writes one page at a time and each page is a read-modify-write on the same month shard, seconds apart. Eventually-consistent reads returned a stale copy, and writing it back dropped everything the earlier pages had added — 462 orders fetched, a fraction stored, and no error anywhere. Fixed by reading with strong consistency, with a regression test that splits the fixture into four batches and asserts every order survives.

**A cached store handle took the dashboard down.** `/api/data` started returning `500 Failed to decode token: Token expired` while the backfill, reading the same shards, was fine. The Blobs store handle was cached at module scope, and it closes over the auth token from the invocation that created it. `/api/data` is polled every two minutes by any open dashboard, so its container never went cold and kept reusing an expired token; rarely-invoked functions got a cold container and a fresh token every time. That asymmetry is the whole tell. The handle is now rebuilt on every call — `getStore()` only parses environment config, so it is cheap.

**A location check swallowed 30 draft orders.** `isPOS()` treated any order with a retail location as POS. Plenty of non-POS orders carry one — a draft written up in a store, an online order fulfilled from one — so those orders fell out of every bucket. Shopify showed 39 drafts; the dashboard showed 9. Every genuine POS order carries `sourceName: 'pos'`, app `Point of Sale` and channel handle `pos`, so the location test bought nothing and cost accuracy.

**The scheduled sync never ran.** `scheduled-sync.mjs` declared `config = { schedule: process.env.SYNC_CRON || '*/15 * * * *' }`. Netlify reads an in-code config by parsing the source at build time rather than executing it, so a computed expression is not something it can recognise as a cron string. The function deployed, appeared healthy, and was simply never registered on a schedule — no invocations across the whole 24-hour log retention window, and a watermark whose last writer was always a manual refresh. Found while writing this document, by noticing the dashboard was eleven hours stale.

Declaring the schedule in `netlify.toml` under `[functions."scheduled-sync"]` **did not fix it** — the toml block is kept because it documents the intent, but Netlify still did not fire the function. Only a **string literal in the function's own `config` export** works. Change the interval by editing that literal, not by adding an environment variable; there deliberately is no env var for it, because that is the trap that caused this.

**Netlify cancelled every push for two days.** See section 5.

**A test that passed or failed depending on luck.** The "a tampered token is rejected" check flipped the signature's last character to `'0'` — a no-op whenever the signature already ended in `'0'`. Now it flips to a guaranteed-different character.

**A clipboard call that never answered.** Creating a report worked: the record was stored, the link was on screen, the page was live. And then the Create button stayed disabled for good and the list of sent links never refreshed — a send that had succeeded, presented as one that had failed. `navigator.clipboard.writeText` does not always reject when it cannot write; in some states it never settles at all, waiting on a permission the page will not be granted. It was being awaited in the middle of the handler. The list now refreshes **before** the copy is attempted, and the copy races a timeout and falls back to selecting the link. The rule this leaves behind: a convenience may never be awaited in the middle of something that matters.

**A slow refresh painting over a newer one.** Found while chasing the above, and a separate bug. Opening the share dialog starts one request for the list of sent links; creating a link starts another moments later. The first was a cold function call and came back **last**, repainting its older answer over the newer one. Any two renders of the same thing from concurrent requests need a sequence check, and this one now has one.

**A blob that had not caught up with its own write.** The report index is a separate blob from the reports. A read issued a second after the write can land on a container that has not seen it yet, so the row just created is passed into the refresh and merged in rather than waited for. Strong consistency is not instantaneous consistency.

**A false alarm worth remembering.** Order #27652 looked missing from every bucket. It was not: Shopify's admin dates it 22 August because it was created at 00:42 UTC, which is 20:42 on the 22nd in New York. Every date in this app is store-local. When an order looks like it is in the wrong day, check the timezone before checking the code.

---

## 9. The Meta Ads join

### What is and is not possible

Meta's Insights API reports **aggregates — per campaign, per day**. It never returns an order id, an email, or a timestamp for an individual purchase. So an order cannot be matched to a Meta purchase "by the time and date it happened": there is no per-purchase record on Meta's side to match against, and two orders in the same hour are indistinguishable in the response.

What joins cleanly is the **campaign**. Shopify records `utm_campaign` on the customer journey and it is the Meta campaign name verbatim. Verified against live data: `CLB_Broad_Catalog_AJ_06/19` and `CLB_Broad_Catalog_500_07/24` appear identically on both sides, and the latter's Meta purchase value of $405.75 is order #27657 to the cent.

The join key (`campaignKey()` in `lib/meta.js`) is deliberately punctuation- and encoding-insensitive. Meta names carry stray spaces the ad manager typed — `CLB_Sales_LV_ P9 _40_07/16` — while the same name arrives from Shopify URL-encoded. Decoding happens **before** collapsing, because a percent escape looks alphanumeric once the percent sign is stripped and `07%2F16` would otherwise key as `07-2f16`.

### Reading the comparison

The two columns are **expected to disagree**, and the disagreement is the point. Meta counts view-through and cross-device purchases that reach the storefront with no campaign attached, which Shopify then credits to Direct. A campaign where Meta reports purchases and Shopify reports none is not a broken join — it is the case for treating a Direct order in that window as ad-influenced.

Worked example from the live account, 17–23 August:

| Campaign | Meta | Shopify last click | Gap |
|---|---|---|---|
| CLB_Broad_Catalog_AJ_06/19 | 4 purchases · $3,480 · $870 spend | 3 · $1,690 | +1 |
| CLB_Broad_Catalog_500_07/24 | 1 · $405.75 · $176 spend | 2 · $1,222.31 | −1 |
| CLB_Sales_LV_ P9 _40_07/16 | 5 · $3,679 · $262 spend · 14.0× | 0 | +5 |

That last row is the interesting one: five purchases Shopify credits somewhere else entirely.

### How it refreshes

The backfill seeds the full 90 days in one request. Each 15-minute sync re-pulls a **trailing seven days**, because Meta keeps revising a day's numbers for roughly 72 hours as attribution settles — re-reading only "today" would leave figures on screen that Ads Manager has since corrected. Rows are keyed by date + campaign id so a re-sync overwrites rather than accumulates.

`syncMetaAds()` never throws. Meta is supplementary evidence; if the token lapses the order dashboard must still render. The failure is recorded in the watermark so `/api/status` can say so out loud instead of leaving stale ad numbers looking current.

---

## 10. Shared findings

Someone filters the dashboard, sees something a stakeholder needs to know about, right-clicks it and sends it. The stakeholder opens a link, sees those exact numbers, and never needs the password.

### The two links, which are not the same thing

| | Needs the password | Numbers | For |
|---|---|---|---|
| **Copy link to this view** | yes | live | a colleague who has the dashboard |
| **Send as report** | no | frozen | a stakeholder who does not |

Both come off the same right-click menu, on any tile, the totals strip, the chart or the order table. The toolbar's **Share finding** button does the same thing — a right-click is not discoverable and does not exist on a phone.

### What is frozen, and what is not

`POST /api/report` takes a **range, a comparison mode and a bucket** — never a number. The figures are rebuilt server-side from storage through `lib/snapshot.js`, the same function `/api/data` uses. That is the point of the module existing: a report is evidence, and evidence a browser could have edited on its way out is not evidence.

The stored record holds the three buckets, the totals, the daily series, the source breakdown, the comparison window resolved from its mode, and optionally the orders behind the focused bucket. It also holds the **view** — the filters it was taken from — which is what the "Open live view" button reassembles.

### The link is the credential

The id is 128 bits of randomness, 32 hex characters. There is no password, by choice: a stakeholder should not have to be given one, and the practical risk to a report is that someone forwards the link, which no password strength addresses.

What that costs, stated plainly: **a forwarded link is forwarded access.** What keeps it bounded:

- `/r/` is the only path the gate opens, and `reportview.mjs` can reach exactly one stored report — not the dashboard, not the order store, not another id
- the id must match `^[0-9a-f]{32}$` before a storage key is built from it
- a malformed, unknown and revoked id all answer the same 404, so a guessed id cannot reveal that it was once real
- `no-store` and `noindex`, so a report never lands in a proxy cache or a search engine
- **customer names are off by default** — the rows carry the sale and its attribution, not the person
- any link can be revoked from the same dialog, which stops it for everyone holding it

Revoking overwrites the record with a tombstone rather than deleting it, so the index and the report can never disagree about whether a link is live.

### The page

`lib/reportpage.js` returns one string. **No scripts, no stylesheet, no font, no CDN** — the chart is server-rendered SVG. Partly so it opens instantly on a phone with bad signal; mostly because a page with no JavaScript cannot be made to do anything other than show what was frozen into it.

It redraws the dashboard's own chart — stacked bars, same rounded axis, same bucket colours, pinned against `public/index.html` by a test. A report that recolours or reshapes the finding makes the recipient do translation work to agree it is the same picture, which is the friction a report exists to remove.

Everything a person typed goes through `esc()` at the point of interpolation. The selftest tries to smuggle a `<script>` through the title and an `onerror` through the note.

### The URL state

`public/viewstate.js` encodes the range, comparison and bucket into the **hash**, not the query string — a hash is never sent to a server and never lands in an access log. The search box is deliberately not part of it, so a shared link can never carry a customer's name.

Every field is validated on the way back in. A link is something a stranger can type: `#start=2026-08-01` alone, a backwards range, `#bucket=../../etc` and an unknown comparison mode all come back as nothing rather than being passed to the API.

---

## 11. Budget report

What to spend next week on Meta and Google, worked out from the orders this store recorded rather than from what the ad platforms claim. Opened from the **Budget** button in the controls bar; `lib/budget.js` does the arithmetic, `/api/budget` reads the storage, and nothing is typed in by hand.

### The window, and why it ends yesterday

**The last seven complete days, in store time.** Today is excluded on purpose: a day that is still running always looks like a collapse in trade, and a budget nudged down every morning by a half-finished Tuesday would be wrong every morning. `?end=YYYY-MM-DD` moves the window for a back-test and refuses any date that is not yet complete.

### What counts as paid

This is the decision the whole report rests on, and it errs towards organic. Evidence of payment has to be *present*:

| Platform | Counts as paid when |
|---|---|
| **Meta** | `fbclid` on the landing page; or a `utm_source` of facebook / fb / instagram / ig / meta / messenger **with** either a paid medium or a `utm_campaign` |
| **Google** | `gclid`, `gbraid`, `wbraid`, `gad_source` or `gad_campaignid` on the landing page; or a `utm_source` of google / youtube **with** a paid medium |

A paid medium is any token in the medium beginning `cpc`, `ppc`, `cpm`, `paid`, `ads`, `display`, `shopping`, `pmax`, `video` or `retarget`. Matched as **tokens, not as a substring**: `paid_social` splits to `paid` + `social` and counts, while `leads` stays one token and does not — a substring test would have found "ads" inside it and started budgeting against a mailing list.

**A plain google.com or instagram.com referral is organic.** It is reported, in its own column of the totals strip, and never divided by a target ROAS. Budgeting against free traffic is the single most expensive mistake this file could make: it has the store paying for clicks it already gets.

Meta gets the campaign-name shortcut and Google does not. Meta's own URL builder writes `utm_campaign` on paid placements and little else does, while `utm_source=google&utm_campaign=…` is something any newsletter tool will happily emit.

Click ids are checked **before** UTMs, because the platform appends them itself and they survive a tracking template somebody forgot to fill — which is this store's live situation: the Google Ads template currently ships an unreplaced `{campaignname}` merge tag.

### How an order's money divides

Half to the first click and half to the last **when they differ**; all of it to the one visit when there is only one, or when Shopify recorded the same visit at both ends — which it does for a session that both opened and converted. An order with no journey at all is credited to nothing and lands in direct/other.

Neither the ad that found the customer nor the click that closed them did the job alone, and every other weighting is a guess dressed as a number.

The last portion takes the **remainder** rather than its own rounded half, so an odd-cent order divides into two amounts that add back to it exactly. Without that, a few hundred orders drift the totals apart by a few cents and the one assertion worth having — that no money went missing — starts failing for nothing.

**Paid media + organic Google + organic Meta + direct/other = recorded sales.** Exactly, on every window. The selftest asserts it on the fixtures.

### Which campaign

In order, first hit wins:

1. `gad_campaignid` or `utm_id` off the landing URL — an id, from the URL itself
2. For Meta, the `utm_campaign` name joined to Meta's own campaign id via `campaignKey()` (section 9), looking back **60 days** of stored insights
3. The `utm_campaign` name on its own
4. A paid click with no tag at all → `(no campaign tag)`

The 60-day lookback is why a campaign that was quiet all week still meets its own spend: names outlive any one week of it. Spend itself only ever comes from the seven days.

### The recommendation

```
recommended weekly  =  attributed sales ÷ target ROAS
```

Everything interesting is the guard rails around that line:

| Situation | What happens | Basis |
|---|---|---|
| Current spend known, target within ±30% | the target | `target` |
| Target above the cap | +30% of current spend | `capped-up` |
| Target below the cap | −30% of current spend | `capped-down` |
| Spending, no recorded sales | spend × 0.7 — never zero | `step-down` |
| Current spend is **zero** | the target, uncapped | `target` |
| Current spend unknown | the target, uncapped | `target` |

The cap exists because a week is a small sample: a budget that triples on one good week halves on the next quiet one. Switching a campaign off is a decision for a person, so spend with nothing to show for it steps down rather than landing on zero by arithmetic. And ±30% of zero is zero, which would hold a merely-paused campaign at nothing for ever — including one that is paused and still selling, which is the row most worth seeing.

Under three orders the row is still produced and **labelled low confidence**. Hiding it would just mean nobody looks.

### Where the spend figures come from

**Meta** — the insight rows already synced into Blobs (section 9), summed over the window. Known when credentials are set *or* when rows exist: a configured account that spent nothing genuinely spent zero, and a token since removed does not unspend last week's money.

**Google** — `GOOGLE_ADS_WEEKLY_SPEND`, because there is no Google Ads connector here. Unset, the tile says **not connected** and the recommendation stands on the target alone. Unknown is never rendered as zero: zero would make every recommendation a capped move away from nothing.

A Meta campaign that **spent and sold nothing** still gets a row. It exists only on the spend side — no order points at it, so nothing in the order loop would create it — and it is the most useful row on the page.

### The panel

Three tiles over a sortable campaign table. The tiles reuse the hero tiles' own classes so the two read as one object, and live in `#bg-tiles` rather than `#tiles` — the bucket handler is bound with `$$('#tiles .tile[data-bucket]')`, so a click on "Meta · recommended weekly" cannot reach it and silently repoint the drill-down table at a different bucket.

| Tile | Hero | Below it |
|---|---|---|
| **Estimated spend** | next 7 days | 14 and 30 days, and the same three at the recommended pace |
| **Meta · recommended weekly** | the recommendation | change vs now, current spend, attributed sales, ROAS, share bar |
| **Google · recommended weekly** | the same, or **—** | when nothing was recorded and no spend is known |

The estimate uses each platform's **current** spend where it is known and its **recommendation** where it is not, and says which half is which — "the next 30 days will cost $X" means something different when half of X is a guess.

Clicking a tile scopes the table to that platform; clicking a campaign row expands the orders behind it and how each sale was divided, down to the share and the amount credited. A sole visit is shown under **attributed sales** rather than under first or last touch: it is both, and putting it in either column would make that column disagree with its own count.

The panel re-reads on every open, on **Recalculate**, and after **Refresh now**. Never cached in the page — a budget figure that is quietly eight hours old is worse than one that takes a second to arrive, because it is read as an instruction rather than as a status.

---

## 11b. Funnel

Ad spend, revenue, channels, new customers and repurchasers per funnel stage, for the page's range. `lib/funnel.js` holds every rule, `/api/funnel` reads the storage, the card sits under the tiles and starts folded.

**One order, one stage.** The last ad clicked in the 30 days before the order decides. No ad click and `customerOrderIndex` above 1 is Retention; anything else is No ad click. eBay buyers share one customer record, so they are never counted as new or repeat.

**Campaign to stage is by name** (`RULES` in `lib/funnel.js`). A new campaign without one of those words falls back to Top for Meta and Middle for Google, so check it once after launch.

**Every visit, not just first and last.** The stored first and last visit put 27 of 240 orders in the wrong campaign (Nov 27 – Dec 26, 2026). `lib/journeys.js` reads all visits during each sync, keeps only the ad clicks (`orders j/<YYYY-MM>`), and walks back 100 older orders per sync until the whole window is done. The card says how many orders in the range still wait.

**Revenue** is product sales before tax and shipping; the tiles are net payment. The note under the table gives both.

**Spend** is uploaded, never committed: this repo is public. `POST /api/funnel` takes `{blocks:[{platform, from, to, rows:[{date,id,name,spend}]}], breakEven}` from the Add spend button or from a job with `x-admin-key`. Finished days only, each block must touch the days already stored, and sending a day again replaces it. Rows live in `ads s/<YYYY-MM>`. Once `META_ACCESS_TOKEN` is set, the sync's Meta rows are used instead.

**Return** uses only orders on days with known spend, so a missing day cannot flatter it. The staff view shows no return: ads run for everyone, not for staff orders alone.

---

## 12. Order notes

What somebody knows about an order that Shopify does not — the customer rang about sizing, this one is a return waiting to happen, the attribution is wrong and here is the screenshot proving it. Click **note** in the Order column of the drill-down table and a panel folds open beneath that row.

### Internal, and that is a promise

The line printed above the box reads: *"Only people with the dashboard password see these. They are never included in a shared report."* Everything below exists to keep it true.

- Notes are **not in `/api/data`**. They have their own endpoint and are fetched only when a fold is opened.
- `lib/report.js` and `lib/reportpage.js` **do not import `lib/notes.js`**, and the selftest asserts that by reading their source. A leak would have to be written on purpose, and it would fail the suite before it shipped.
- Screenshots are served by `/api/note-image`, which sits behind the same password gate as the rest. An image endpoint anyone could hit by id would quietly make every note public.
- Three checks come at the same promise from different angles: a note's text must not appear in a snapshot, must not appear in a rendered report page, and the report code must not be able to reach a note at all.

That strictness is the point. The store asked for somewhere to write plainly; plain writing only happens when nobody is weighing who might end up holding the link.

### Keys, and the one place a string from outside reaches storage

Notes are keyed by the Shopify **order id**, not the order number — numbers are display strings a store can reformat, the id is the thing Shopify promises is stable. `orderKey()` reduces `gid://shopify/Order/6227812352089` to its numeric tail and **refuses anything that is not 1–32 digits**, before a blob key exists. The id arrives on a query string, so that check is the boundary; `n/../meta/watermark` is refused rather than cleaned up. Image ids are v4 uuids, validated the same way.

### Screenshots

**They can be pasted.** That is the whole feature — a screenshot starts life on the clipboard, and anything that makes someone save it to disk first is a step at which they stop bothering. ⌘V / Ctrl-V into the text box attaches it; drag-and-drop and a file picker are there too.

The browser **shrinks before it uploads**: longest edge to 1600px, quality 0.82. A phone screenshot is four megabytes of pixels nobody will look at closely, and 1600px reads perfectly in both the thumbnail and the lightbox over it. PNG and GIF are **kept as PNG** — re-encoding a screenshot of *text* as JPEG puts ringing around every letter, and text is exactly what these hold. Everything else goes to JPEG.

Each image is posted **on its own**, not with the note. Six screenshots in one body would be ten megabytes of base64 against a function limit of six, and the failure would land only after the slowest upload had already finished. One at a time also lets the page show which one is still going.

Images are stored as base64 inside an ordinary JSON record rather than as raw binary. That costs a third more space on an object of a few hundred kilobytes, and buys one storage path that behaves identically on Netlify and on the local filesystem the tests run against — worth considerably more than the bytes.

**Deleting a note deletes its screenshots.** An image nobody can reach from anywhere is a thing that sits in storage for ever, because nobody will ever come back to clean it up.

### The table

Every row carries `data-oid`, **including rows with no journey data** — those are often the ones most worth a note, and journey data is what decides whether a row opens the *drawer*, not whether it can be written about.

The pill shows a count once there is one (`2 notes · 1 📎`). Those counts come from `/api/notes?index=1`, one request for every order that has a note, loaded before the first render — one request per visible row would be a hundred requests to answer a question about a handful. The index holds a count and a 160-character preview, never the notes themselves, and the preview is what the search box matches so that **searching finds what people wrote**, not only what Shopify recorded.

Saving patches the one badge that changed rather than calling `renderTable()`, which rebuilds every row and would tear out the fold the person is typing in.

### Limits

`MAX_NOTES_PER_ORDER` 40 · `MAX_TEXT` 4,000 (trimmed, not rejected) · `MAX_IMAGES_PER_NOTE` 6 · `MAX_IMAGE_BYTES` 2.5MB · types `png` `jpeg` `webp` `gif`. Each is a guess at "more than anyone sensibly needs", set so that a paste loop cannot quietly fill the store. A note with neither words nor a picture is refused — that is a mis-click, not a note.

Authors are free text, remembered in `localStorage`, because the dashboard has one shared password and no idea who is typing. Wrapped in try/catch: a private window that refuses storage should cost you a remembered name, not the feature.

---

## 13. Known limits

- Ranges older than `COVERAGE_DAYS` are refused — that data was never stored. Raise it and re-run the backfill.
- Scheduled functions only run on published production deploys, not deploy previews.
- Shopify's `staffMember` needs the `read_users` scope we do not request. Staff credit comes from order notes instead.
- Netlify function logs are retained for 24 hours. Anything older is gone.
- A shared report link has no password. Revoking is the only control; there is no expiry, and no record of who opened one.
- A report is frozen at creation. Re-sending a finding after the numbers move means creating a new link, not refreshing an old one.
- The budget report sees only what Shopify recorded on the customer journey. A click that converted on another device, or was stripped of its tags by an app browser, lands in direct/other and quietly understates whichever platform bought it.
- Google spend is whatever `GOOGLE_ADS_WEEKLY_SPEND` says. Nothing checks it against Google.
- Notes have no edit history and no per-person identity — one shared password, and an author field anyone can type anything into. A deleted note is gone.
- The notes index walks every order that has one. Fine at a few hundred; it would want paging at a few thousand.
- The repo is public. Nothing secret is in it, but it should be private.
- `clb23-dashboard-netlify_1.zip` is still committed at the repo root and should be deleted.

## 14. Open items

| | |
|---|---|
| **Push the string-literal cron in `scheduled-sync.mjs`** | committed locally, not yet deployed — until it ships the sync only runs when someone presses Refresh now |
| Add `META_ACCESS_TOKEN` and `META_AD_ACCOUNT_ID`, then redeploy | campaign panel stays hidden until then |
| Rename `app 2`, clear the base directory, drop the `ignore` line | removes the deploy trap at its root |
| Move to a local git clone | one commit per change instead of one per directory |
| Make the repo private, delete the committed zip | |
