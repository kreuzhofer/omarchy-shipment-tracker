// One Amazon account's run in its already open Chrome tab: the order history,
// then at most 6 pages (order searches, and order details pages where a
// search lists no tracker link, for manual Order IDs, then tracker
// pages for non-Terminal Shipments), reached through the history's own links
// and search form, with 4–12 s random gaps. Any sign-in or challenge page
// stops the run at once; nothing is ever submitted or clicked.
import { classifyPage, HISTORY_URL, inferCarrier, isDigitalOrder, isEmptyOrderSearch, orderDetailsUrl, orderSearchUrl, parseHistory, parseOrderDetails, parseTracker, renderState } from "./pages.mjs";
import { amazonStatus, parseEstimate } from "./status.mjs";
import { isTrackingNumber } from "../carriers.mjs";
import { isDropped } from "../retention.mjs";
import { TERMINAL } from "../shipments.mjs";

export const MAX_TRACKER_PAGES = 6;
const between = (min, max) => min + Math.random() * (max - min);

// Waits a moment after the load event before reading, like a person would.
const settle = (sleep) => sleep(Math.round(between(1000, 3000)));
const gap = (sleep) => sleep(Math.round(between(4000, 12000)));
// A Business history renders its order cards after the load event.
const RENDER_POLL_MS = 1000;
const RENDER_WAIT_MS = 10_000;

// Returns { reason, readings, pages, unmapped, owned, notOwned, images,
// listed, boxes }. `reason` is
// null for a full run, else the Health reason ("signed-out", "challenge",
// "shape", "network") that stopped it; readings taken before the stop are
// still returned. `known(key)` returns the Shipment already in shipments.json,
// if any. `historyLoaded`: the tab already shows the history (right after a
// Login).
//
// `lookFor`: Order IDs added by hand that this account may own. One listed in
// the history is owned at no cost; any other is searched for with the
// history's own order search, one page each, which counts against the cap.
// `owned` and `notOwned` list what was found out. A search page that says it
// found nothing is `notOwned` (#75). A search page that can't be read (an
// unknown layout, or cards still not rendered) never stops the run once the
// history was read: that Order is left for the next run and counted in
// `unprobed`.
//
// A search that found the Order but lists no tracker link for it (a delivered
// Order in the hzsearch layout, #96) is followed by the Order's details page,
// one more page against the cap, whose tracker links are taken as the
// Order's Shipments. It is read only while two pages are left, so the
// tracker page it leads to fits in the same run. A details page that can't be
// read, or lists no tracker link, never stops the run: the Order stays owned,
// is counted in `undetailed` and is tried again next run.
//
// `dropped` holds the keys retention dropped; their tracker pages are never
// read again (see retention.mjs).
//
// `images`: [{ key, imageUrl }] for every Shipment the history (or an order
// search) listed with a product image, Terminal ones included (see images.mjs).
//
// `listed`: how many Shipments the history listed (null when it wasn't
// read); `business`: the history was in the Business layout. `boxes`: the history's and order searches' delivery boxes for the
// diagnostic line ({ boxes, withImage, hosts }, no IDs or URLs).
export async function readAccount(tab, { known, sleep, now, timeZone, historyLoaded = false, lookFor = [], dropped = new Set() }) {
  const result = { reason: null, readings: [], pages: 0, unmapped: 0, owned: [], notOwned: [], unprobed: 0, undetailed: 0, images: [], listed: null, boxes: { boxes: 0, withImage: 0, hosts: {} } };
  const noteBoxes = ({ stats }) => {
    result.boxes.boxes += stats.boxes;
    result.boxes.withImage += stats.withImage;
    for (const [host, n] of Object.entries(stats.hosts)) result.boxes.hosts[host] = (result.boxes.hosts[host] ?? 0) + n;
  };
  const noteImages = (listed) => {
    for (const s of listed) if (s.imageUrl) result.images.push({ key: shipmentKey(s), imageUrl: s.imageUrl });
  };
  if (!historyLoaded) {
    result.pages++;
    if (!(await tab.navigate(HISTORY_URL))) return { ...result, reason: "network" };
    await settle(sleep);
  }
  const page = await readRenderedPage(tab, sleep);
  if (page.reason) return { ...result, reason: page.reason };
  const history = parseHistory(page.html);
  if (!history.ok) return { ...result, reason: "shape" };
  noteBoxes(history);
  result.listed = history.shipments.length;
  result.business = renderState(page.html).business;

  const listed = [...history.shipments];
  noteImages(listed);
  let budget = MAX_TRACKER_PAGES;
  for (const orderId of lookFor) {
    if (history.orderIds.has(orderId)) {
      result.owned.push(orderId);
      continue;
    }
    if (budget === 0) continue;
    budget--;
    await gap(sleep);
    result.pages++;
    if (!(await tab.navigate(orderSearchUrl(orderId)))) return { ...result, reason: "network" };
    await settle(sleep);
    const page = await readRenderedPage(tab, sleep);
    if (page.reason) return { ...result, reason: page.reason };
    const found = parseHistory(page.html);
    if (!found.ok || (!found.orderIds.has(orderId) && renderState(page.html).pending)) {
      if (isEmptyOrderSearch(page.url, page.html)) result.notOwned.push(orderId);
      else result.unprobed++;
      continue;
    }
    noteBoxes(found);
    if (!found.orderIds.has(orderId)) {
      result.notOwned.push(orderId);
      continue;
    }
    result.owned.push(orderId);
    for (const s of found.shipments) {
      if (s.orderId === orderId && !listed.some((l) => l.orderId === orderId && l.packageIndex === s.packageIndex)) {
        listed.push(s);
        noteImages([s]);
      }
    }
    if (listed.some((l) => l.orderId === orderId) || isDigitalOrder(orderId) || budget < 2) continue;
    budget--;
    await gap(sleep);
    result.pages++;
    if (!(await tab.navigate(orderDetailsUrl(orderId)))) return { ...result, reason: "network" };
    await settle(sleep);
    const details = await readPage(tab);
    if (details.reason) return { ...result, reason: details.reason };
    const packages = parseOrderDetails(details.html, orderId);
    if (!packages.ok || packages.shipments.length === 0) {
      result.undetailed++;
      continue;
    }
    // The title the Order already has (from mail) when the page names none.
    const knownTitle = known(`amazon:${orderId}`)?.title;
    for (const s of packages.shipments) {
      s.title ??= knownTitle && knownTitle !== orderId ? knownTitle : null;
      listed.push(s);
      noteImages([s]);
    }
  }

  const targets = trackerPagesToRead(listed.filter((s) => !isDropped(dropped, shipmentKey(s))), known, budget);
  for (const target of targets) {
    await gap(sleep);
    result.pages++;
    if (!(await tab.navigate(target.href))) return { ...result, reason: "network" };
    await settle(sleep);
    const tracker = await readPage(tab);
    if (tracker.reason) return { ...result, reason: tracker.reason };
    const parsed = parseTracker(tracker.html);
    if (!parsed.ok) return { ...result, reason: "shape" };
    const reading = trackerReading(target, parsed, now(), timeZone);
    if (!reading.mapped) result.unmapped++;
    result.readings.push(reading);
  }
  return result;
}

// Terminal Shipments are never re-fetched. Of the rest, Shipments not seen yet
// come first (newest Order first), then the least recently read, so a long
// history is worked through over several runs.
function trackerPagesToRead(shipments, known, cap) {
  return shipments
    .map((s, order) => ({ s, order, seen: known(shipmentKey(s)) }))
    .filter(({ seen }) => !TERMINAL.has(seen?.status))
    .sort((a, b) => (a.seen?.lastSeenAt ?? "").localeCompare(b.seen?.lastSeenAt ?? "") || a.order - b.order)
    .slice(0, cap)
    .map(({ s }) => s);
}

async function readPage(tab) {
  const url = await tab.url();
  const html = await tab.html();
  return { reason: classifyPage(url, html), url, html };
}

// readPage for a history or order search page. A Business-layout page ships
// `orderCard…Skeleton` placeholders and renders its cards client-side, so it
// is read again every second until no placeholder is left and two reads in a
// row show the same number of boxes (at least one), for up to 10 s; then
// whatever is there is read. The same page is only read again (no navigation), so this counts
// against no page cap.
async function readRenderedPage(tab, sleep) {
  let page = await readPage(tab);
  if (page.reason) return page;
  let state = renderState(page.html);
  for (let waited = 0; state.business && waited < RENDER_WAIT_MS; waited += RENDER_POLL_MS) {
    await sleep(RENDER_POLL_MS);
    const next = await readPage(tab);
    if (next.reason) return next;
    const nextState = renderState(next.html);
    // No box at all may still be a page that hasn't rendered: wait on.
    const rendered = nextState.business && !nextState.pending && nextState.boxes > 0 && nextState.boxes === state.boxes;
    page = next;
    state = nextState;
    if (rendered) break;
  }
  return page;
}

export const shipmentKey = ({ orderId, packageIndex }) => `amazon:${orderId}#${packageIndex}`;

function trackerReading(target, { state, carrierText }, now, timeZone) {
  const orderId = state.orderId;
  const packageIndex = String(state.packageIndex ?? target.packageIndex);
  // Not `<orderId>-InvalidId`, Amazon's placeholder for an untracked parcel.
  const trackingNumber = isTrackingNumber(state.trackingId) ? state.trackingId : null;
  const { status, mapped } = amazonStatus(state);
  const estimate = parseEstimate(state.promise?.promiseMessage, now, timeZone);
  return {
    key: shipmentKey({ orderId, packageIndex }),
    orderId,
    status,
    mapped,
    estimate,
    // The window end Delayed compares against (see applyReading).
    window: estimate?.to ?? null,
    title: target.title,
    // Amazon's page lists no events; a newly reached milestone stands for one.
    trackingEvent: `${state.progressTracker?.numberOfReachedMilestones ?? 0}@${state.progressTracker?.lastReachedMilestone ?? ""}`,
    trackingNumber,
    carrier: inferCarrier(carrierText, trackingNumber),
  };
}

// Waits for the user to sign in in the visible window: success is the order
// history loading without a challenge. Returns "ok", "cancelled" (the user
// closed the tab or window, or `signal` aborted: Cancel) or "timed-out".
//
// Only `tab.closed` and `signal` mean cancelled. A read that fails while the
// window is still open is the user's sign-in navigating under it (a redirect
// between DOM.getDocument and DOM.getOuterHTML makes Chrome answer "Could not
// find node with given id"), so the next poll tries again.
export async function waitForSignIn(tab, { now, sleep, deadline, signal }) {
  let closed = false;
  tab.closed.then(() => { closed = true; });
  signal?.addEventListener("abort", () => { closed = true; }, { once: true });
  if (signal?.aborted) closed = true;
  try {
    await tab.navigate(HISTORY_URL);
  } catch (e) {
    if (e.code !== "browser") throw e;
  }
  while (!closed && now() < deadline) {
    try {
      const page = await readPage(tab);
      if (!page.reason && parseHistory(page.html).ok) return "ok";
    } catch (e) {
      if (e.code !== "browser") throw e;
      if (closed) break;
    }
    await sleep(2000);
  }
  return closed ? "cancelled" : "timed-out";
}
