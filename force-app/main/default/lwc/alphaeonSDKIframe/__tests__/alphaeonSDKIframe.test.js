import { createElement } from "lwc";
import AlphaeonSDKIframe from "c/alphaeonSDKIframe";
import { getRecord } from "lightning/uiRecordApi";
import getClientConfig from "@salesforce/apex/AlphaeonSDKController.getClientConfig";

// Mock the Apex config method as a wire adapter so the test can emit data.
jest.mock(
  "@salesforce/apex/AlphaeonSDKController.getClientConfig",
  () => {
    const { createApexTestWireAdapter } = require("@salesforce/sfdx-lwc-jest");
    return { default: createApexTestWireAdapter(jest.fn()) };
  },
  { virtual: true }
);

const DEFAULT_MAPPINGS = [
  {
    sObjectName: "Account",
    sourceField: "Phone",
    targetField: "mobilePhone",
    transformName: "digits_only"
  },
  {
    sObjectName: "Account",
    sourceField: "BillingPostalCode",
    targetField: "zip",
    transformName: "none"
  },
  {
    sObjectName: "Account",
    sourceField: "ShippingPostalCode",
    targetField: "zip",
    transformName: "none"
  },
  {
    sObjectName: "Account",
    sourceField: "Name",
    targetField: "locationName",
    transformName: "none"
  }
];

const ACCOUNT_RECORD = {
  apiName: "Account",
  fields: {
    Name: { value: "Acme Eye Care" },
    Phone: { value: "(555) 123-4567" },
    BillingPostalCode: { value: "90210" },
    ShippingPostalCode: { value: null }
  }
};

function flushPromises() {
  return Promise.resolve();
}

// Most tests exercise other behavior, so they get a valid default location
// unless they pass `defaultLocationId` explicitly (null = none configured).
function emitConfig(mappings = DEFAULT_MAPPINGS, defaultLocationId = "5366") {
  getClientConfig.emit({
    clientId: "abc",
    environment: "sandbox",
    configured: true,
    defaultLocationId,
    mappings
  });
}

const VF_ORIGIN = "https://example--c.vf.force.com";

/** Fakes the VF iframe's ready handshake; returns the postMessage spy. */
async function handshake(element) {
  const iframe = element.shadowRoot.querySelector("iframe");
  const postSpy = jest.fn();
  Object.defineProperty(iframe, "contentWindow", {
    value: { postMessage: postSpy },
    configurable: true
  });
  const readyEvent = new MessageEvent("message", {
    data: { source: "alphaeon-vf", type: "alphaeon:ready" },
    origin: VF_ORIGIN
  });
  Object.defineProperty(readyEvent, "source", {
    value: iframe.contentWindow,
    configurable: true
  });
  window.dispatchEvent(readyEvent);
  await flushPromises();
  return postSpy;
}

const LOCATION_MAPPING = {
  sObjectName: "Account",
  sourceField: "Alphaeon_Location_Id__c",
  targetField: "locationId",
  transformName: "none"
};

async function mountAccount(mappings, defaultLocationId, fields) {
  const element = createElement("c-alphaeon-s-d-k-iframe", {
    is: AlphaeonSDKIframe
  });
  element.recordId = "001000000000001AAA";
  document.body.appendChild(element);
  emitConfig(mappings, defaultLocationId);
  await flushPromises();
  getRecord.emit({ apiName: "Account", fields });
  await flushPromises();
  return element;
}

function missingLocationNotice(element) {
  return element.shadowRoot.querySelector('[data-id="missing-location"]');
}

describe("c-alphaeon-s-d-k-iframe", () => {
  afterEach(() => {
    while (document.body.firstChild) {
      document.body.removeChild(document.body.firstChild);
    }
    jest.clearAllMocks();
  });

  it("renders the Visualforce iframe with the config query param", () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    element.configDeveloperName = "Default";
    document.body.appendChild(element);

    const iframe = element.shadowRoot.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe.src).toContain("/apex/AlphaeonSDK");
    expect(iframe.src).toContain("cfg=Default");
  });

  it("includes the environment override in the iframe src when set", () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    element.environmentOverride = "production";
    document.body.appendChild(element);

    const iframe = element.shadowRoot.querySelector("iframe");
    expect(iframe.src).toContain("env=production");
  });

  it("expands to a full-viewport overlay while the SDK modal is open", async () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    document.body.appendChild(element);

    const iframe = element.shadowRoot.querySelector("iframe");
    const fakeWindow = { postMessage: jest.fn() };
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWindow,
      configurable: true
    });

    const origin = "https://example--c.vf.force.com";
    const dispatch = (data) => {
      const ev = new MessageEvent("message", { data, origin });
      Object.defineProperty(ev, "source", {
        value: fakeWindow,
        configurable: true
      });
      window.dispatchEvent(ev);
    };

    dispatch({ source: "alphaeon-vf", type: "alphaeon:ready" });
    await flushPromises();
    expect(iframe.getAttribute("style")).not.toContain("position:fixed");

    dispatch({
      source: "alphaeon-vf",
      type: "alphaeon:event",
      data: { type: "modal_opened" }
    });
    await flushPromises();
    expect(iframe.getAttribute("style")).toContain("position:fixed");
    expect(iframe.getAttribute("style")).toContain("100vw");

    // onComplete fires while the modal is still showing its confirmation
    // screen, so the overlay must stay up.
    dispatch({
      source: "alphaeon-vf",
      type: "alphaeon:complete",
      data: { status: "application_sent" }
    });
    await flushPromises();
    expect(iframe.getAttribute("style")).toContain("position:fixed");

    // onExit is always followed by onClose; it doesn't collapse on its own.
    dispatch({ source: "alphaeon-vf", type: "alphaeon:exit", data: null });
    await flushPromises();
    expect(iframe.getAttribute("style")).toContain("position:fixed");

    dispatch({
      source: "alphaeon-vf",
      type: "alphaeon:close",
      data: { completed: true, reason: "dismissed" }
    });
    await flushPromises();
    expect(iframe.getAttribute("style")).not.toContain("position:fixed");
  });

  it("posts mapped account data to the iframe after a ready handshake", async () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    element.recordId = "001000000000001AAA";
    document.body.appendChild(element);

    // Config first so the LWC knows which Account fields to fetch.
    emitConfig();
    await flushPromises();

    // Now provide the wired record.
    getRecord.emit(ACCOUNT_RECORD);
    await flushPromises();

    const iframe = element.shadowRoot.querySelector("iframe");
    const postSpy = jest.fn();
    const fakeWindow = { postMessage: postSpy };
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWindow,
      configurable: true
    });

    const readyEvent = new MessageEvent("message", {
      data: { source: "alphaeon-vf", type: "alphaeon:ready" },
      origin: "https://example--c.vf.force.com"
    });
    Object.defineProperty(readyEvent, "source", {
      value: fakeWindow,
      configurable: true
    });
    window.dispatchEvent(readyEvent);
    await flushPromises();

    expect(postSpy).toHaveBeenCalledTimes(1);
    const [message, targetOrigin] = postSpy.mock.calls[0];
    expect(targetOrigin).toBe("https://example--c.vf.force.com");
    expect(message.type).toBe("alphaeon:render");
    // Phone digits only, zip from BillingPostalCode (shipping is empty -> skipped),
    // name -> locationName.
    expect(message.payload.customerData.mobilePhone).toBe("5551234567");
    expect(message.payload.customerData.zip).toBe("90210");
    expect(message.payload.practiceData.locationName).toBe("Acme Eye Care");
  });

  it("applies the last_4_digits transform for SSN-like fields", async () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    element.recordId = "001000000000001AAA";
    document.body.appendChild(element);

    emitConfig([
      {
        sObjectName: "Account",
        sourceField: "Last4Ssn__c",
        targetField: "last4Ssn",
        transformName: "last_4_digits"
      }
    ]);
    await flushPromises();

    getRecord.emit({
      apiName: "Account",
      fields: {
        Last4Ssn__c: { value: "123-45-6789" }
      }
    });
    await flushPromises();

    const iframe = element.shadowRoot.querySelector("iframe");
    const postSpy = jest.fn();
    const fakeWindow = { postMessage: postSpy };
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWindow,
      configurable: true
    });

    const readyEvent = new MessageEvent("message", {
      data: { source: "alphaeon-vf", type: "alphaeon:ready" },
      origin: "https://example--c.vf.force.com"
    });
    Object.defineProperty(readyEvent, "source", {
      value: fakeWindow,
      configurable: true
    });
    window.dispatchEvent(readyEvent);
    await flushPromises();

    expect(postSpy).toHaveBeenCalledTimes(1);
    const [message] = postSpy.mock.calls[0];
    expect(message.payload.customerData.last4Ssn).toBe("6789");
  });

  it("auto-detects Contact from the recordId prefix even when sobjectType is left at Account", async () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    // 003 prefix => Contact. Admin forgot to flip the SObject Type property.
    element.recordId = "003000000000001AAA";
    document.body.appendChild(element);

    emitConfig([
      {
        sObjectName: "Account",
        sourceField: "Phone",
        targetField: "mobilePhone",
        transformName: "digits_only"
      },
      {
        sObjectName: "Contact",
        sourceField: "MobilePhone",
        targetField: "mobilePhone",
        transformName: "digits_only"
      }
    ]);
    await flushPromises();

    getRecord.emit({
      apiName: "Contact",
      fields: {
        MobilePhone: { value: "(415) 555-9876" }
      }
    });
    await flushPromises();

    const iframe = element.shadowRoot.querySelector("iframe");
    const postSpy = jest.fn();
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage: postSpy },
      configurable: true
    });

    const readyEvent = new MessageEvent("message", {
      data: { source: "alphaeon-vf", type: "alphaeon:ready" },
      origin: "https://example--c.vf.force.com"
    });
    Object.defineProperty(readyEvent, "source", {
      value: iframe.contentWindow,
      configurable: true
    });
    window.dispatchEvent(readyEvent);
    await flushPromises();

    const [message] = postSpy.mock.calls[0];
    expect(message.payload.customerData.mobilePhone).toBe("4155559876");
  });

  it("uses Contact mappings when sobjectType is Contact", async () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    element.recordId = "003000000000001AAA";
    element.sobjectType = "Contact";
    document.body.appendChild(element);

    // Mappings span both SObjects; only the Contact ones should apply.
    emitConfig([
      {
        sObjectName: "Account",
        sourceField: "Phone",
        targetField: "mobilePhone",
        transformName: "digits_only"
      },
      {
        sObjectName: "Contact",
        sourceField: "MobilePhone",
        targetField: "mobilePhone",
        transformName: "digits_only"
      },
      {
        sObjectName: "Contact",
        sourceField: "FirstName",
        targetField: "firstName",
        transformName: "none"
      },
      {
        sObjectName: "Contact",
        sourceField: "LastName",
        targetField: "lastName",
        transformName: "none"
      }
    ]);
    await flushPromises();

    getRecord.emit({
      apiName: "Contact",
      fields: {
        MobilePhone: { value: "(415) 555-9876" },
        FirstName: { value: "Jane" },
        LastName: { value: "Doe" }
      }
    });
    await flushPromises();

    const iframe = element.shadowRoot.querySelector("iframe");
    const postSpy = jest.fn();
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage: postSpy },
      configurable: true
    });

    const readyEvent = new MessageEvent("message", {
      data: { source: "alphaeon-vf", type: "alphaeon:ready" },
      origin: "https://example--c.vf.force.com"
    });
    Object.defineProperty(readyEvent, "source", {
      value: iframe.contentWindow,
      configurable: true
    });
    window.dispatchEvent(readyEvent);
    await flushPromises();

    const [message] = postSpy.mock.calls[0];
    expect(message.payload.customerData.mobilePhone).toBe("4155559876");
    expect(message.payload.customerData.firstName).toBe("Jane");
    expect(message.payload.customerData.lastName).toBe("Doe");
  });

  it("applies first_5_digits, first_word, and last_word transforms", async () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    element.recordId = "001000000000001AAA";
    document.body.appendChild(element);

    emitConfig([
      {
        sObjectName: "Account",
        sourceField: "BillingPostalCode",
        targetField: "zip",
        transformName: "first_5_digits"
      },
      {
        sObjectName: "Account",
        sourceField: "Name",
        targetField: "firstName",
        transformName: "first_word"
      },
      {
        sObjectName: "Account",
        sourceField: "Name",
        targetField: "lastName",
        transformName: "last_word"
      }
    ]);
    await flushPromises();

    getRecord.emit({
      apiName: "Account",
      fields: {
        Name: { value: "  John Quincy Adams  " },
        BillingPostalCode: { value: "94110-1234" }
      }
    });
    await flushPromises();

    const iframe = element.shadowRoot.querySelector("iframe");
    const postSpy = jest.fn();
    const fakeWindow = { postMessage: postSpy };
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeWindow,
      configurable: true
    });

    const readyEvent = new MessageEvent("message", {
      data: { source: "alphaeon-vf", type: "alphaeon:ready" },
      origin: "https://example--c.vf.force.com"
    });
    Object.defineProperty(readyEvent, "source", {
      value: fakeWindow,
      configurable: true
    });
    window.dispatchEvent(readyEvent);
    await flushPromises();

    const [message] = postSpy.mock.calls[0];
    expect(message.payload.customerData.zip).toBe("94110");
    expect(message.payload.customerData.firstName).toBe("John");
    expect(message.payload.customerData.lastName).toBe("Adams");
  });

  it("falls back to the next mapping when the first source field is empty", async () => {
    const element = createElement("c-alphaeon-s-d-k-iframe", {
      is: AlphaeonSDKIframe
    });
    element.recordId = "001000000000001AAA";
    document.body.appendChild(element);

    emitConfig();
    await flushPromises();
    getRecord.emit({
      apiName: "Account",
      fields: {
        Name: { value: "Acme" },
        Phone: { value: null },
        BillingPostalCode: { value: null },
        ShippingPostalCode: { value: "94110" }
      }
    });
    await flushPromises();

    const iframe = element.shadowRoot.querySelector("iframe");
    const postSpy = jest.fn();
    Object.defineProperty(iframe, "contentWindow", {
      value: { postMessage: postSpy },
      configurable: true
    });

    const readyEvent = new MessageEvent("message", {
      data: { source: "alphaeon-vf", type: "alphaeon:ready" },
      origin: "https://example--c.vf.force.com"
    });
    Object.defineProperty(readyEvent, "source", {
      value: iframe.contentWindow,
      configurable: true
    });
    window.dispatchEvent(readyEvent);
    await flushPromises();

    const [message] = postSpy.mock.calls[0];
    expect(message.payload.customerData.zip).toBe("94110");
    expect(message.payload.customerData.mobilePhone).toBeUndefined();
  });

  describe("locationId resolution", () => {
    it("uses the config default when the record has no mapped locationId", async () => {
      const element = await mountAccount(DEFAULT_MAPPINGS, "5366", {
        Name: { value: "Acme" },
        Phone: { value: "5551234567" }
      });

      const postSpy = await handshake(element);

      expect(postSpy).toHaveBeenCalledTimes(1);
      expect(postSpy.mock.calls[0][0].payload.practiceData.locationId).toBe(
        "5366"
      );
      expect(missingLocationNotice(element)).toBeNull();
    });

    it("prefers the mapped locationId over the default, trimming whitespace", async () => {
      const element = await mountAccount([LOCATION_MAPPING], "5366", {
        Alphaeon_Location_Id__c: { value: " 3947 " }
      });

      const postSpy = await handshake(element);

      expect(postSpy.mock.calls[0][0].payload.practiceData.locationId).toBe(
        "3947"
      );
    });

    it("falls back to the default when the mapped field is empty on this record", async () => {
      const element = await mountAccount([LOCATION_MAPPING], "5366", {
        Alphaeon_Location_Id__c: { value: null }
      });

      const postSpy = await handshake(element);

      expect(postSpy.mock.calls[0][0].payload.practiceData.locationId).toBe(
        "5366"
      );
    });

    it("skips rendering when there is no mapped value and no default", async () => {
      const element = await mountAccount(DEFAULT_MAPPINGS, null, {
        Name: { value: "Acme" }
      });

      expect(element.shadowRoot.querySelector("iframe")).toBeNull();
      expect(missingLocationNotice(element).textContent).toBe(
        "No Alphaeon location ID is configured for this record."
      );
    });

    it("does not fall back to the default when the mapped value is non-numeric", async () => {
      const element = await mountAccount([LOCATION_MAPPING], "5366", {
        Alphaeon_Location_Id__c: { value: "LOC-3947" }
      });

      expect(element.shadowRoot.querySelector("iframe")).toBeNull();
      expect(missingLocationNotice(element)).not.toBeNull();
    });

    it.each(["LOC-5678", "0", "12.5", "-3"])(
      "rejects an invalid default location id (%s)",
      async (bad) => {
        const element = await mountAccount(DEFAULT_MAPPINGS, bad, {
          Name: { value: "Acme" }
        });

        expect(element.shadowRoot.querySelector("iframe")).toBeNull();
        expect(missingLocationNotice(element)).not.toBeNull();
      }
    );

    it("restores the iframe once a record with a valid location loads", async () => {
      const element = await mountAccount([LOCATION_MAPPING], null, {
        Alphaeon_Location_Id__c: { value: null }
      });
      expect(element.shadowRoot.querySelector("iframe")).toBeNull();

      getRecord.emit({
        apiName: "Account",
        fields: { Alphaeon_Location_Id__c: { value: "3947" } }
      });
      await flushPromises();

      expect(missingLocationNotice(element)).toBeNull();
      const postSpy = await handshake(element);
      expect(postSpy.mock.calls[0][0].payload.practiceData.locationId).toBe(
        "3947"
      );
    });
  });

  describe("other objects and relationship paths", () => {
    const INVOICE = "fw2__Invoice__c";
    const LOCATION_PATH =
      "fw2__Opportunity__r.Account.Location__r.Alphaeon_Location_ID__c";

    // UI API nests spanned fields: each relationship hop is a cell whose
    // value is itself a record with its own `fields`.
    function invoiceRecord(locationId, extraFields = {}) {
      return {
        apiName: INVOICE,
        fields: {
          fw2__Opportunity__r: {
            value: {
              apiName: "Opportunity",
              fields: {
                Account: {
                  value: {
                    apiName: "Account",
                    fields: {
                      Location__r: {
                        value: {
                          apiName: "Location__c",
                          fields: {
                            Alphaeon_Location_ID__c: { value: locationId }
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          ...extraFields
        }
      };
    }

    async function mountInvoice(mappings, record, opts = {}) {
      const element = createElement("c-alphaeon-s-d-k-iframe", {
        is: AlphaeonSDKIframe
      });
      element.recordId = "a0X000000000001AAA";
      element.objectApiName = INVOICE;
      if (opts.componentType) element.componentType = opts.componentType;
      document.body.appendChild(element);
      emitConfig(mappings, opts.defaultLocationId ?? null);
      await flushPromises();
      getRecord.emit(record);
      await flushPromises();
      return element;
    }

    const PATH_MAPPING = {
      sObjectName: INVOICE,
      sourceField: LOCATION_PATH,
      targetField: "locationId",
      transformName: "none"
    };

    it("requests relationship paths qualified by the page's object", async () => {
      await mountInvoice([PATH_MAPPING], invoiceRecord("3947"));

      expect(getRecord.getLastConfig().optionalFields).toEqual([
        `${INVOICE}.${LOCATION_PATH}`
      ]);
    });

    it("resolves a multi-hop relationship path into the payload", async () => {
      const element = await mountInvoice([PATH_MAPPING], invoiceRecord("3947"));

      const postSpy = await handshake(element);
      expect(postSpy.mock.calls[0][0].payload.practiceData.locationId).toBe(
        "3947"
      );
    });

    it("treats an empty lookup along the path as no value", async () => {
      const element = await mountInvoice(
        [PATH_MAPPING],
        {
          apiName: INVOICE,
          fields: { fw2__Opportunity__r: { value: null } }
        },
        { defaultLocationId: "5366" }
      );

      const postSpy = await handshake(element);
      expect(postSpy.mock.calls[0][0].payload.practiceData.locationId).toBe(
        "5366"
      );
    });

    it("prefers objectApiName over the recordId prefix and sobjectType", async () => {
      const element = createElement("c-alphaeon-s-d-k-iframe", {
        is: AlphaeonSDKIframe
      });
      element.recordId = "001000000000001AAA";
      element.objectApiName = INVOICE;
      element.sobjectType = "Contact";
      document.body.appendChild(element);
      emitConfig([...DEFAULT_MAPPINGS, PATH_MAPPING], null);
      await flushPromises();

      expect(getRecord.getLastConfig().optionalFields).toEqual([
        `${INVOICE}.${LOCATION_PATH}`
      ]);
    });

    describe("txnData for checkout", () => {
      const TXN_MAPPINGS = [
        PATH_MAPPING,
        {
          sObjectName: INVOICE,
          sourceField: "fw2__Total__c",
          targetField: "amount",
          transformName: "none"
        },
        {
          sObjectName: INVOICE,
          sourceField: "Name",
          targetField: "clientTxnIdentifier",
          transformName: "none"
        },
        {
          sObjectName: INVOICE,
          sourceField: "fw2__Description__c",
          targetField: "description",
          transformName: "none"
        }
      ];

      function missingAmountNotice(element) {
        return element.shadowRoot.querySelector('[data-id="missing-amount"]');
      }

      it("maps amount (rounded to cents), description and clientTxnIdentifier", async () => {
        const element = await mountInvoice(
          TXN_MAPPINGS,
          invoiceRecord("3947", {
            fw2__Total__c: { value: 1500.456 },
            Name: { value: "INV-0042" },
            fw2__Description__c: { value: "Lens Replacement" }
          }),
          { componentType: "checkout:merchant:button" }
        );

        const postSpy = await handshake(element);
        expect(postSpy.mock.calls[0][0].payload.txnData).toEqual({
          amount: 1500.46,
          clientTxnIdentifier: "INV-0042",
          description: "Lens Replacement"
        });
        expect(missingAmountNotice(element)).toBeNull();
      });

      it.each([null, 0, -5, "abc"])(
        "blocks checkout when the amount is missing or invalid (%s)",
        async (bad) => {
          const element = await mountInvoice(
            TXN_MAPPINGS,
            invoiceRecord("3947", { fw2__Total__c: { value: bad } }),
            { componentType: "checkout:merchant:button" }
          );

          expect(element.shadowRoot.querySelector("iframe")).toBeNull();
          expect(missingAmountNotice(element).textContent).toBe(
            "No transaction amount is available for this record."
          );
        }
      );

      it("omits txnData and doesn't require an amount for status components", async () => {
        const element = await mountInvoice(
          [PATH_MAPPING],
          invoiceRecord("3947")
        );

        const postSpy = await handshake(element);
        expect(postSpy.mock.calls[0][0].payload.txnData).toBeUndefined();
        expect(missingAmountNotice(element)).toBeNull();
      });
    });
  });
});
