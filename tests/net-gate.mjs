// The tests' network gate, as pi-domo's: `tests/run.mjs` loads it through `--import` in `NODE_OPTIONS` in the test runner and
// every Node process it starts, the processes those start too, and it lets them reach only this machine's loopback
// addresses and Unix sockets. A refusal fails the call with ERR_TEST_NET_DENIED and is written to PI_TEST_NET_LOG, which
// fails the run even where the caller swallows the error. PI_TEST_NET=allow lets a process through, for what declares
// that it needs the network; PI_TEST_NET_ALLOW lets it reach the host names it lists, comma-separated, and writes each
// connection to PI_TEST_NET_USED. Plain JavaScript, as Pi and npm load it too. What it does not reach: programs other
// than Node, native addons that open sockets themselves, and Node started with NODE_OPTIONS cleared.
import { appendFileSync } from "node:fs";
import dgram from "node:dgram";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const CODE = "ERR_TEST_NET_DENIED";
const allowed = new Set((process.env.PI_TEST_NET_ALLOW ?? "").split(",").map((name) => name.trim().toLowerCase()).filter(Boolean));

if (process.env.PI_TEST_NET !== "allow" && !globalThis[Symbol.for("pi-tests.net-gate")]) {
	globalThis[Symbol.for("pi-tests.net-gate")] = true;

	/** Whether `host` is this machine: a loopback address, `localhost`, or none, which means it. */
	const loopback = (host) => {
		if (host === undefined || host === null || host === "" || host === "localhost") return true;
		const name = String(host).replace(/^\[|\]$/g, "").toLowerCase();
		if (name === "localhost" || name.endsWith(".localhost")) return true;
		if (net.isIPv4(name)) return name.startsWith("127.") || name === "0.0.0.0";
		if (net.isIPv6(name)) return name === "::1" || name === "::" || /^::ffff:127\./.test(name) || /^(0:){7}1$/.test(name);
		return false;
	};
	/** Whether `host` is a name PI_TEST_NET_ALLOW lists, which is then noted in PI_TEST_NET_USED. */
	const listed = (host, what) => {
		if (!allowed.has(String(host ?? "").toLowerCase())) return false;
		if (process.env.PI_TEST_NET_USED) {
			try {
				appendFileSync(process.env.PI_TEST_NET_USED, `${what} ${host}\n`);
			} catch {}
		}
		return true;
	};

	/** The error of a refused call, which is also written where the test process looks. */
	const refuse = (what, target) => {
		const line = `${process.pid} ${what} ${target} (${process.argv.slice(1, 3).join(" ")})`;
		if (process.env.PI_TEST_NET_LOG) {
			try {
				appendFileSync(process.env.PI_TEST_NET_LOG, `${line}\n`);
			} catch {}
		}
		return Object.assign(new Error(`tests: no network but this machine's: ${what} ${target}`), { code: CODE });
	};

	// Every TCP connection, of `net`, `tls`, `http`, `https`, `http2`, `fetch`, and `WebSocket`, is a socket's connect.
	const connect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function (...args) {
		const [first] = args;
		const options = Array.isArray(first) ? first[0] : first;
		let host;
		let port;
		if (options && typeof options === "object") {
			if (typeof options.path === "string" && options.path !== "") return connect.apply(this, args);
			[host, port] = [options.host, options.port];
		} else if (typeof first === "string" && !/^\d+$/.test(first)) return connect.apply(this, args);
		else [port, host] = [first, typeof args[1] === "string" ? args[1] : undefined];
		if (loopback(host) || listed(host, "connect")) return connect.apply(this, args);
		const error = refuse("connect", `${host}:${port}`);
		process.nextTick(() => this.destroy(error));
		return this;
	};

	// Lookups and DNS queries: only `localhost` is looked up; any other name would ask a resolver on the network.
	const callbackOf = (args) => args.findLast((arg) => typeof arg === "function");
	for (const target of [dns, dns.Resolver.prototype]) {
		for (const key of new Set([...Object.keys(target), ...Object.getOwnPropertyNames(target)])) {
			if (!/^(lookup|lookupService|resolve\w*|reverse)$/.test(key) || typeof target[key] !== "function") continue;
			const real = target[key];
			target[key] = function (name, ...rest) {
				if (key === "lookup" && (loopback(name) || listed(name, "lookup"))) return real.call(this, name, ...rest);
				const callback = callbackOf(rest);
				const error = refuse(key, String(name));
				if (callback) return void process.nextTick(() => callback(error));
				throw error;
			};
		}
	}
	for (const target of [dns.promises, dns.promises.Resolver.prototype]) {
		for (const key of new Set([...Object.keys(target), ...Object.getOwnPropertyNames(target)])) {
			if (!/^(lookup|lookupService|resolve\w*|reverse)$/.test(key) || typeof target[key] !== "function") continue;
			const real = target[key];
			target[key] = function (name, ...rest) {
				if (key === "lookup" && (loopback(name) || listed(name, "lookup"))) return real.call(this, name, ...rest);
				return Promise.reject(refuse(key, String(name)));
			};
		}
	}

	// UDP.
	const send = dgram.Socket.prototype.send;
	dgram.Socket.prototype.send = function (...args) {
		const address = args.find((arg, i) => i > 0 && typeof arg === "string");
		if (address === undefined || loopback(address)) return send.apply(this, args);
		const error = refuse("udp", address);
		const callback = callbackOf(args);
		if (callback) return void process.nextTick(() => callback(error));
		throw error;
	};
	const udpConnect = dgram.Socket.prototype.connect;
	dgram.Socket.prototype.connect = function (port, address, ...rest) {
		if (typeof address !== "string" || loopback(address)) return udpConnect.call(this, port, address, ...rest);
		const error = refuse("udp", `${address}:${port}`);
		const callback = callbackOf(rest);
		if (callback) return void process.nextTick(() => callback(error));
		throw error;
	};
	// What modules import by name, as `import { lookup } from "node:dns"`, is patched too.
	syncBuiltinESMExports();
}
