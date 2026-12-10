import { LightningElement, api, wire } from "lwc";
import { getRecord } from "lightning/uiRecordApi";
import getClientConfig from "@salesforce/apex/AlphaeonSDKController.getClientConfig";

const VF_PATH = "/apex/AlphaeonSDK";

const PRACTICE_TARGETS = new Set(["locationName", "locationId"]);
const TXN_TARGETS = new Set(["amount", "description", "clientTxnIdentifier"]);

const MISSING_AMOUNT_MESSAGE =
  "No transaction amount is available for this record.";

// txnData.amount is a number in dollars; the SDK honors two decimals and asks
// integrators to round, so normalize here. Anything non-positive or
// non-numeric is dropped so it can't reach checkout as a bogus amount.
function normalizeAmount(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (s === "") return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

/**
 * Reads a (possibly relationship-spanning) field from a UI API record.
 * "Phone" reads fields.Phone; "Account.Location__r.Code__c" walks
 * fields.Account.value.fields.Location__r.value.fields.Code__c. Returns null
 * when any hop is missing or the lookup is empty.
 */
function readFieldPath(record, path) {
  const segments = String(path).split(".");
  let node = record;
  for (let i = 0; i < segments.length; i++) {
    const cell = node && node.fields ? node.fields[segments[i]] : null;
    if (!cell) return null;
    if (i === segments.length - 1) return cell.value;
    node = cell.value;
  }
  return null;
}

// Alphaeon location IDs are positive integers. The embed modal coerces
// anything else with `Number(id) || 0`, and the API then rejects location 0
// with a misleading "Partner does not have access to this location" 403, so
// refuse to render rather than send a bad ID.
const LOCATION_ID_PATTERN = /^[1-9]\d*$/;

const MISSING_LOCATION_MESSAGE =
  "No Alphaeon location ID is configured for this record.";

function normalizeLocationId(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  return s === "" ? null : s;
}

// Salesforce IDs encode their SObject in the first three characters; this map
// lets the LWC auto-detect the placement's type so admins don't have to keep
// the SObject Type property in sync with the record page they drop onto.
const KEY_PREFIX_TO_SOBJECT = {
  "001": "Account",
  "003": "Contact"
};

function sobjectFromRecordId(recordId) {
  if (typeof recordId !== "string" || recordId.length < 3) return null;
  return KEY_PREFIX_TO_SOBJECT[recordId.slice(0, 3)] || null;
}

function applyTransform(raw, transform) {
  if (raw == null) return null;
  const s = String(raw);
  switch (transform) {
    case "digits_only":
      return s.replace(/\D/g, "");
    case "last_4_digits":
      return s.replace(/\D/g, "").slice(-4);
    case "first_5_digits":
      // Handles zip+4 ("94110-1234"), spaces, and pre-stripped ("94110").
      return s.replace(/\D/g, "").slice(0, 5);
    case "first_word": {
      const parts = s.trim().split(/\s+/);
      return parts[0] || "";
    }
    case "last_word": {
      const parts = s.trim().split(/\s+/);
      return parts[parts.length - 1] || "";
    }
    case "lowercase":
      return s.toLowerCase();
    case "uppercase":
      return s.toUpperCase();
    case "trim":
      return s.trim();
    default:
      return s;
  }
}

/**
 * Hosts the Alphaeon JS SDK inside a Visualforce iframe and pushes the currently
 * selected record's details into it via postMessage. Field-to-SDK-property mapping
 * is driven by Alphaeon_Field_Mapping__mdt records, so admins can adapt to org
 * data models (custom SSN/DOB/location fields, alternate phone fields, etc.)
 * without redeploying the LWC.
 */
export default class AlphaeonSDKIframe extends LightningElement {
  /** Auto-populated on a Lightning record page. */
  @api
  get recordId() {
    return this._recordId;
  }
  set recordId(v) {
    this._recordId = v;
    this._rebuildFieldList();
  }

  /** Auto-populated on a Lightning record page with the page's SObject API
   *  name, so any object (e.g. fw2__Invoice__c) works without metadata edits. */
  @api
  get objectApiName() {
    return this._objectApiName;
  }
  set objectApiName(v) {
    this._objectApiName = v;
    this._rebuildFieldList();
  }

  /** Which SDK component to render. */
  @api componentType = "customer_status:merchant:badge";

  /** DeveloperName of the Alphaeon_Config__mdt record to use. */
  @api configDeveloperName = "Default";

  /** Optional per-placement environment override ('sandbox' | 'production'). */
  @api environmentOverride;

  /** Fallback SObject API name for placements where the page doesn't supply
   *  objectApiName. Drives which mapping records apply and which fields the
   *  LWC fetches. */
  @api sobjectType = "Account";

  /** iframe height in pixels. */
  @api iframeHeight = 50;

  account;
  errorMessage;
  environmentLabel;
  notConfigured = false;
  overlayActive = false;
  locationMissing = false;
  amountMissing = false;

  _recordId;
  _objectApiName;
  _mappings = [];
  _defaultLocationId = null;
  _accountFields = [];
  _vfOrigin = null;
  _pendingPayload = null;
  _onMessage;

  /** Effective SObject for this placement: the record page's objectApiName,
   *  then the recordId's prefix-derived type, then the @api property for
   *  AppPage/HomePage placements or unrecognized prefixes. */
  get resolvedSobjectType() {
    return (
      this._objectApiName ||
      sobjectFromRecordId(this._recordId) ||
      this.sobjectType ||
      "Account"
    );
  }

  _rebuildFieldList() {
    const sob = this.resolvedSobjectType.toLowerCase();
    this._accountFields = (this._mappings || [])
      .filter(
        (m) => (m.sObjectName || "").toLowerCase() === sob && m.sourceField
      )
      .map((m) => `${this.resolvedSobjectType}.${m.sourceField}`);
  }

  // --- Lifecycle -------------------------------------------------------------
  connectedCallback() {
    this._onMessage = this.handleMessage.bind(this);
    window.addEventListener("message", this._onMessage);
  }

  disconnectedCallback() {
    window.removeEventListener("message", this._onMessage);
  }

  // --- Data ------------------------------------------------------------------
  @wire(getClientConfig, { configDeveloperName: "$configDeveloperName" })
  wiredConfig({ data, error }) {
    if (data) {
      this.environmentLabel = (
        this.environmentOverride ||
        data.environment ||
        ""
      ).toLowerCase();
      this.notConfigured = !data.configured;
      this._mappings = data.mappings || [];
      this._defaultLocationId = normalizeLocationId(data.defaultLocationId);
      this._rebuildFieldList();
    } else if (error) {
      this.environmentLabel = (this.environmentOverride || "").toLowerCase();
    }
  }

  // optionalFields (not fields): if a configured field doesn't exist in the
  // org or the running user lacks FLS, LDS silently omits it instead of
  // failing the whole batch — important since this LWC shares its query with
  // any other component on the same page.
  @wire(getRecord, { recordId: "$recordId", optionalFields: "$_accountFields" })
  wiredAccount({ data, error }) {
    // The wire fires once with an empty field list before config loads; skip
    // until we actually have mappings.
    if (!this._accountFields || this._accountFields.length === 0) {
      return;
    }
    if (data) {
      this.account = data;
      this.errorMessage = undefined;
      this.pushAccountToFrame();
    } else if (error) {
      // LDS consolidates getRecord requests across every component subscribed
      // to the same recordId; a single bad field on another component (or in
      // the page layout) fails the shared query and surfaces here even when
      // our own requests are optional. Log for diagnostics but proceed with
      // an empty payload so the SDK still renders and prompts the user.
      // eslint-disable-next-line no-console
      console.warn(
        "AlphaeonSDKIframe: LDS getRecord error (continuing with empty payload)",
        this.reduceError(error)
      );
      this.account = { fields: {} };
      this.errorMessage = undefined;
      this.pushAccountToFrame();
    }
  }

  // --- iframe ----------------------------------------------------------------
  get iframeSrc() {
    let url = `${VF_PATH}?cfg=${encodeURIComponent(this.configDeveloperName || "Default")}`;
    if (this.environmentOverride) {
      url += `&env=${encodeURIComponent(this.environmentOverride)}`;
    }
    return url;
  }

  get frameStyle() {
    if (this.overlayActive) {
      return "position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:9999;border:none;background:#fff;";
    }
    const h = parseInt(this.iframeHeight, 10) || 50;
    return `width:100%;height:${h}px;border:none;`;
  }

  get showConfigWarning() {
    return this.notConfigured === true;
  }

  get missingLocationMessage() {
    return MISSING_LOCATION_MESSAGE;
  }

  get missingAmountMessage() {
    return MISSING_AMOUNT_MESSAGE;
  }

  /** The SDK iframe is only mounted while the payload is usable (a valid
   *  location ID, plus an amount for checkout); otherwise it's torn down so
   *  no stale registration survives. */
  get showFrame() {
    return !this.locationMissing && !this.amountMissing;
  }

  get isCheckout() {
    return String(this.componentType || "").startsWith("checkout:");
  }

  // --- Messaging -------------------------------------------------------------
  handleMessage(event) {
    const msg = event && event.data;
    if (!msg || msg.source !== "alphaeon-vf") {
      return;
    }

    // Only trust messages that originate from our own iframe's window.
    const frame = this.template.querySelector("iframe");
    if (!frame || event.source !== frame.contentWindow) {
      return;
    }

    if (msg.type === "alphaeon:ready") {
      // Trust and remember the iframe's origin; reply only to it from now on.
      this._vfOrigin = event.origin;
      this.pushAccountToFrame();
      return;
    }

    // Only accept follow-up events from the origin we already trust.
    if (event.origin !== this._vfOrigin) {
      return;
    }

    // Expand the iframe to a full-viewport overlay while the SDK's modal is
    // up; otherwise its UI is clipped to the inline placement. Only collapse
    // on the SDK's onClose: onComplete fires while the modal is still open on
    // its confirmation screen (e.g. after sending an OTA), so collapsing there
    // squeezes the still-open modal into the inline strip.
    const sdkEventType =
      msg.type === "alphaeon:event" && msg.data ? msg.data.type : null;
    if (sdkEventType === "modal_opened") {
      this.overlayActive = true;
    } else if (msg.type === "alphaeon:close") {
      this.overlayActive = false;
    }

    this.dispatchEvent(
      new CustomEvent("alphaeonevent", {
        detail: { type: msg.type, data: msg.data }
      })
    );
  }

  pushAccountToFrame() {
    const payload = this.buildPayload();
    if (!payload) {
      return;
    }
    this.locationMissing = !LOCATION_ID_PATTERN.test(
      payload.practiceData.locationId || ""
    );
    // The SDK requires txnData.amount for checkout:* components.
    this.amountMissing =
      this.isCheckout && !(payload.txnData && payload.txnData.amount != null);
    if (this.locationMissing || this.amountMissing) {
      this.overlayActive = false;
      this._pendingPayload = null;
      return;
    }
    const frame = this.template.querySelector("iframe");
    if (frame && frame.contentWindow && this._vfOrigin) {
      frame.contentWindow.postMessage(
        { type: "alphaeon:render", payload },
        this._vfOrigin
      );
      this._pendingPayload = null;
    } else {
      // Frame not ready yet; it will be flushed when "ready" arrives.
      this._pendingPayload = payload;
    }
  }

  buildPayload() {
    if (!this.account || !this._mappings) {
      return null;
    }
    const customerData = {};
    const practiceData = {};
    const txnData = {};

    const sob = this.resolvedSobjectType.toLowerCase();
    for (const m of this._mappings) {
      if ((m.sObjectName || "").toLowerCase() !== sob) continue;
      const target = m.targetField;
      if (!target || !m.sourceField) continue;
      const raw = readFieldPath(this.account, m.sourceField);
      if (raw == null || raw === "") continue;
      let value = applyTransform(raw, m.transformName);
      if (target === "amount") value = normalizeAmount(value);
      if (value == null || value === "") continue;
      // First non-empty mapping for a given target wins, so an ordered chain
      // like Billing-then-Shipping postal code degrades gracefully.
      let bucket = customerData;
      if (PRACTICE_TARGETS.has(target)) bucket = practiceData;
      else if (TXN_TARGETS.has(target)) bucket = txnData;
      if (bucket[target] == null || bucket[target] === "") {
        bucket[target] = value;
      }
    }

    // A mapped value always wins, even a malformed one: silently swapping in
    // the default could attribute the patient to the wrong practice. The
    // default only covers records with no mapped locationId at all.
    const mappedLocationId = normalizeLocationId(practiceData.locationId);
    if (mappedLocationId != null) {
      practiceData.locationId = mappedLocationId;
    } else if (this._defaultLocationId != null) {
      practiceData.locationId = this._defaultLocationId;
    } else {
      delete practiceData.locationId;
    }

    const payload = {
      componentType: this.componentType,
      customerData,
      practiceData
    };
    // txnData is required for checkout:* and ignored by customer_status:*, so
    // only send it when something was mapped.
    if (Object.keys(txnData).length > 0) {
      payload.txnData = txnData;
    }
    return payload;
  }

  // --- Utils -----------------------------------------------------------------
  reduceError(error) {
    if (Array.isArray(error.body)) {
      return error.body.map((e) => e.message).join(", ");
    } else if (error.body && typeof error.body.message === "string") {
      return error.body.message;
    }
    return "Unable to load account details.";
  }
}
