/**
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	errors,
	registerServiceWorker,
	subscribe,
	unsubscribe,
	urlBase64ToUint8Array,
} from "../../src/client/subscribe.js";

interface SubscriptionStub {
	toJSON(): Record<string, unknown>;
}

/**
 * The headers `subscribe()` sent, read out of the spy without asserting the
 * shape of a call that may not have happened. Optional chaining into a cast
 * says "no call" and "no headers" the same way — as a TypeError three lines
 * later, naming neither.
 */
function sentHeaders(spy: ReturnType<typeof vi.fn>): Headers {
	const call = spy.mock.calls[0];
	if (!call) throw new Error("fetch was never called");
	const init: unknown = call[1];
	if (typeof init !== "object" || init === null || !("headers" in init)) {
		throw new Error("fetch was called without an init object");
	}
	const { headers } = init;
	if (!(headers instanceof Headers)) {
		throw new Error("the request carried no Headers");
	}
	return headers;
}

function installNavigatorMocks(opts: {
	subscription: SubscriptionStub;
	registerSpy?: ReturnType<typeof vi.fn>;
	subscribeSpy?: ReturnType<typeof vi.fn>;
	/** What the browser already holds. Default: nothing. */
	current?: {
		options: { applicationServerKey: ArrayBuffer | null };
		unsubscribe: () => Promise<boolean>;
	};
}) {
	const subscribeSpy =
		opts.subscribeSpy ?? vi.fn().mockResolvedValue(opts.subscription);
	const registration = {
		pushManager: {
			subscribe: subscribeSpy,
			getSubscription: vi.fn().mockResolvedValue(opts.current ?? null),
		},
	};
	const registerSpy =
		opts.registerSpy ?? vi.fn().mockResolvedValue(registration);
	Object.defineProperty(globalThis.navigator, "serviceWorker", {
		configurable: true,
		value: {
			register: registerSpy,
			ready: Promise.resolve(registration),
		},
	});
	return { registerSpy, subscribeSpy };
}

afterEach(() => {
	vi.unstubAllGlobals();
	if ("serviceWorker" in globalThis.navigator) {
		Object.defineProperty(globalThis.navigator, "serviceWorker", {
			configurable: true,
			value: undefined,
		});
	}
});

describe("nova > client > urlBase64ToUint8Array", () => {
	it("converts a 65-byte VAPID key from base64url to a Uint8Array", () => {
		const bytes = new Uint8Array(65);
		bytes[0] = 0x04;
		for (let i = 1; i < 65; i++) bytes[i] = i;
		const encoded = btoa(String.fromCharCode(...bytes))
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");

		const decoded = urlBase64ToUint8Array(encoded);
		expect(decoded).toBeInstanceOf(Uint8Array);
		expect(decoded.length).toBe(65);
		expect(decoded[0]).toBe(0x04);
		expect(Array.from(decoded.slice(1, 5))).toEqual([1, 2, 3, 4]);
	});
});

describe("nova > client > registerServiceWorker", () => {
	it("registers the SW at the default /sw.js path", async () => {
		const { registerSpy } = installNavigatorMocks({
			subscription: { toJSON: () => ({}) },
		});
		await registerServiceWorker();
		expect(registerSpy).toHaveBeenCalledWith("/sw.js", { scope: "/" });
	});

	it("registers the SW at a custom path when provided", async () => {
		const { registerSpy } = installNavigatorMocks({
			subscription: { toJSON: () => ({}) },
		});
		await registerServiceWorker("/custom-sw.js");
		expect(registerSpy).toHaveBeenCalledWith("/custom-sw.js", { scope: "/" });
	});

	it("throws E_NOVA_SERVICE_WORKER_UNSUPPORTED when serviceWorker is unavailable", async () => {
		Object.defineProperty(globalThis.navigator, "serviceWorker", {
			configurable: true,
			value: undefined,
		});
		await expect(registerServiceWorker()).rejects.toBeInstanceOf(
			errors.E_NOVA_SERVICE_WORKER_UNSUPPORTED,
		);
	});
});

describe("nova > client > subscribe", () => {
	const VAPID_KEY = "BNcRdreA-fake-vapid-public-key";
	const SAMPLE_PUSH = {
		endpoint: "https://fcm.googleapis.com/fcm/send/abc",
		keys: { p256dh: "p256-fake", auth: "auth-fake" },
	};

	it("posts the subscription JSON to the default endpoint", async () => {
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		installNavigatorMocks({ subscription });
		const fetchSpy = vi
			.fn()
			.mockResolvedValue(
				new Response(
					JSON.stringify({ ok: true, endpoint: SAMPLE_PUSH.endpoint }),
					{ status: 201 },
				),
			);
		vi.stubGlobal("fetch", fetchSpy);

		const result = await subscribe(VAPID_KEY);
		expect(result).toBe(subscription);
		expect(fetchSpy).toHaveBeenCalledWith(
			"/api/nova/subscribe",
			expect.objectContaining({
				method: "POST",
				credentials: "include",
			}),
		);
		expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({
			body: JSON.stringify(SAMPLE_PUSH),
		});
		expect(sentHeaders(fetchSpy).get("content-type")).toBe("application/json");
	});

	it("drops a subscription made with another VAPID key first", async () => {
		const steps: string[] = [];
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		installNavigatorMocks({
			subscription,
			current: {
				options: { applicationServerKey: new Uint8Array([4, 1, 2]).buffer },
				unsubscribe: async () => {
					steps.push("unsubscribe");
					return true;
				},
			},
			subscribeSpy: vi.fn(async () => {
				steps.push("subscribe");
				return subscription;
			}),
		});
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response("{}", { status: 201 })),
		);

		await subscribe(VAPID_KEY);
		expect(steps).toEqual(["unsubscribe", "subscribe"]);
	});

	it("keeps a subscription made with the same VAPID key", async () => {
		const unsubscribeSpy = vi.fn().mockResolvedValue(true);
		const key = Uint8Array.from(urlBase64ToUint8Array(VAPID_KEY));
		installNavigatorMocks({
			subscription: { toJSON: () => SAMPLE_PUSH },
			current: {
				options: { applicationServerKey: key.buffer },
				unsubscribe: unsubscribeSpy,
			},
		});
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response("{}", { status: 201 })),
		);

		await subscribe(VAPID_KEY);
		expect(unsubscribeSpy).not.toHaveBeenCalled();
	});

	it("forwards a Bearer accessToken in the Authorization header", async () => {
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		installNavigatorMocks({ subscription });
		const fetchSpy = vi
			.fn()
			.mockResolvedValue(new Response("{}", { status: 201 }));
		vi.stubGlobal("fetch", fetchSpy);

		await subscribe(VAPID_KEY, { accessToken: "abc.def.ghi" });
		const headers = sentHeaders(fetchSpy);
		expect(headers.get("authorization")).toBe("Bearer abc.def.ghi");
		expect(headers.get("content-type")).toBe("application/json");
	});

	it("merges custom headers and lets them override the accessToken shortcut", async () => {
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		installNavigatorMocks({ subscription });
		const fetchSpy = vi
			.fn()
			.mockResolvedValue(new Response("{}", { status: 201 }));
		vi.stubGlobal("fetch", fetchSpy);

		await subscribe(VAPID_KEY, {
			accessToken: "shorthand-token",
			headers: {
				authorization: "Bearer explicit-token",
				"x-tenant-id": "t-42",
			},
		});
		const headers = sentHeaders(fetchSpy);
		expect(headers.get("authorization")).toBe("Bearer explicit-token");
		expect(headers.get("x-tenant-id")).toBe("t-42");
	});

	it("does not synthesize an Authorization header when neither accessToken nor headers provide one", async () => {
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		installNavigatorMocks({ subscription });
		const fetchSpy = vi
			.fn()
			.mockResolvedValue(new Response("{}", { status: 201 }));
		vi.stubGlobal("fetch", fetchSpy);

		await subscribe(VAPID_KEY);
		const headers = sentHeaders(fetchSpy);
		expect(headers.has("authorization")).toBe(false);
	});

	it("honours custom endpoint and credentials", async () => {
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		installNavigatorMocks({ subscription });
		const fetchSpy = vi
			.fn()
			.mockResolvedValue(new Response("{}", { status: 201 }));
		vi.stubGlobal("fetch", fetchSpy);

		await subscribe(VAPID_KEY, {
			endpoint: "/v2/push/subscribe",
			credentials: "same-origin",
		});
		expect(fetchSpy).toHaveBeenCalledWith(
			"/v2/push/subscribe",
			expect.objectContaining({ credentials: "same-origin" }),
		);
	});

	it("calls pushManager.subscribe with userVisibleOnly + applicationServerKey", async () => {
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		const { subscribeSpy } = installNavigatorMocks({ subscription });
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response("{}", { status: 201 })),
		);

		await subscribe(VAPID_KEY);
		expect(subscribeSpy.mock.calls[0]?.[0]).toEqual({
			userVisibleOnly: true,
			applicationServerKey: expect.any(Uint8Array),
		});
	});

	it("throws E_NOVA_ENDPOINT_REJECTED on non-2xx response", async () => {
		const subscription: SubscriptionStub = { toJSON: () => SAMPLE_PUSH };
		installNavigatorMocks({ subscription });
		vi.stubGlobal(
			"fetch",
			vi
				.fn()
				.mockResolvedValue(
					new Response("nope", { status: 401, statusText: "Unauthorized" }),
				),
		);

		await expect(subscribe(VAPID_KEY)).rejects.toMatchObject({
			code: "E_NOVA_ENDPOINT_REJECTED",
			status: 401,
			responseBody: "nope",
		});
	});

	it("throws E_NOVA_SERVICE_WORKER_UNSUPPORTED when serviceWorker is unavailable", async () => {
		Object.defineProperty(globalThis.navigator, "serviceWorker", {
			configurable: true,
			value: undefined,
		});
		await expect(subscribe(VAPID_KEY)).rejects.toBeInstanceOf(
			errors.E_NOVA_SERVICE_WORKER_UNSUPPORTED,
		);
	});
});

describe("nova > client > unsubscribe", () => {
	const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";

	function installExisting(existing: { endpoint: string } | null): {
		browserUnsubscribe: ReturnType<typeof vi.fn>;
	} {
		const browserUnsubscribe = vi.fn().mockResolvedValue(true);
		const current =
			existing === null
				? null
				: { endpoint: existing.endpoint, unsubscribe: browserUnsubscribe };
		Object.defineProperty(globalThis.navigator, "serviceWorker", {
			configurable: true,
			value: {
				ready: Promise.resolve({
					pushManager: { getSubscription: vi.fn().mockResolvedValue(current) },
				}),
			},
		});
		return { browserUnsubscribe };
	}

	it("tells the server, then drops the browser's subscription", async () => {
		const { browserUnsubscribe } = installExisting({ endpoint: ENDPOINT });
		const fetchSpy = vi
			.fn()
			.mockResolvedValue(new Response("{}", { status: 200 }));
		vi.stubGlobal("fetch", fetchSpy);

		expect(await unsubscribe({ accessToken: "t0k" })).toBe(true);

		expect(fetchSpy).toHaveBeenCalledWith(
			"/api/nova/subscribe",
			expect.objectContaining({
				method: "DELETE",
				credentials: "include",
				body: JSON.stringify({ endpoint: ENDPOINT }),
			}),
		);
		expect(sentHeaders(fetchSpy).get("authorization")).toBe("Bearer t0k");
		expect(browserUnsubscribe).toHaveBeenCalledOnce();
	});

	it("answers false and sends nothing when the browser holds no subscription", async () => {
		installExisting(null);
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);

		expect(await unsubscribe()).toBe(false);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("treats a 404 as already gone on the server", async () => {
		const { browserUnsubscribe } = installExisting({ endpoint: ENDPOINT });
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response("{}", { status: 404 })),
		);

		expect(await unsubscribe()).toBe(true);
		expect(browserUnsubscribe).toHaveBeenCalledOnce();
	});

	it("still drops the browser's subscription when the server refuses, then reports it", async () => {
		const { browserUnsubscribe } = installExisting({ endpoint: ENDPOINT });
		vi.stubGlobal(
			"fetch",
			vi.fn().mockResolvedValue(new Response("no", { status: 401 })),
		);

		await expect(unsubscribe()).rejects.toMatchObject({
			code: "E_NOVA_ENDPOINT_REJECTED",
			status: 401,
		});
		// A dead endpoint is cleaned server-side at its next push (410).
		expect(browserUnsubscribe).toHaveBeenCalledOnce();
	});
});
