import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

// Use the installed Pi host and its jiti; no test-only dependencies are needed.
const require = createRequire(process.env.PI_PACKAGE_DIR
	? fs.realpathSync(path.join(process.env.PI_PACKAGE_DIR, "package.json")) : import.meta.url);
const { createJiti } = require("jiti");
const hostJiti = createJiti(process.env.PI_PACKAGE_DIR ? fs.realpathSync(path.join(process.env.PI_PACKAGE_DIR, "package.json")) : import.meta.url);
const aliases = Object.fromEntries(["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"].map((name) => [name, hostJiti.esmResolve(name)]));
const jiti = createJiti(import.meta.url, { alias: aliases });
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "delegate-model-test-"));
process.env.PI_CODING_AGENT_DIR = temp;
delete process.env.PI_DELEGATE_DEPTH;
const { loadDisabled, saveDisabled, modelPolicy } = await jiti.import("../model-policy.ts");
const { modelPicker } = await jiti.import("../model-picker.ts");
const { default: extension } = await jiti.import("../index.ts");
const { initTheme } = await jiti.import(aliases["@earendil-works/pi-coding-agent"]);
const file = path.join(temp, "delegate-models.json");
const catalog = [
	{ provider: "p", id: "cheap", cost: { input: 1 } },
	{ provider: "p", id: "large", reasoning: true, cost: { input: 10 } },
	{ provider: "q", id: "cheap", cost: { input: 2 } },
	{ provider: "q", id: "literal:high", cost: { input: 3 } },
];
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log(`ok ${checks} - ${name}`); };
const tools = new Map();
const commands = new Map();
const pi = { on() {}, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand(name, command) { commands.set(name, command); } };
const ctx = { cwd: temp, model: catalog[0], modelRegistry: { getAll: () => catalog, getAvailable: () => catalog } };
const call = (name, params, context = ctx) => tools.get(name).execute("test", params, undefined, undefined, context);
try {
	check("missing file enables everything", () => assert.equal(loadDisabled(file).size, 0));
	check("atomic persistence retains absent identities", () => {
		saveDisabled(file, new Set(["gone/old", "p/cheap"]));
		assert.deepEqual([...loadDisabled(file)], ["gone/old", "p/cheap"]);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.ok(!fs.readdirSync(temp).some((name) => name.startsWith(".delegate-models-")));
	});
	check("exact provider identity, suffixes and literal colons", () => {
		const policy = modelPolicy(catalog, loadDisabled(file));
		assert.equal(policy.available.length, 3);
		assert.equal(policy.resolve("q/cheap:high"), "q/cheap:high");
		assert.equal(policy.resolve("q/literal:high"), "q/literal:high");
		for (const value of ["p/cheap", "p/cheap:high", "cheap", "p/ch", "P/cheap", "p/cheap:invalid", ""]) assert.throws(() => policy.resolve(value));
	});
	check("malformed preferences fail closed", () => {
		for (const value of ["{", "null", '{"version":2,"disabled":[]}', '{"version":1,"disabled":[3]}', '{"version":1,"disabled":["bare"]}', '{"version":1,"disabled":[],"typo":1}']) {
			fs.writeFileSync(file, value);
			assert.throws(() => loadDisabled(file), /Invalid delegation model preferences/);
		}
	});
	saveDisabled(file, new Set(["p/cheap"]));
	extension(pi);
	for (const params of [
		{ agent: "scout", task: "test", model: "p/cheap" },
		{ agent: "scout", task: "test", model: "p/cheap:high" },
		{ tasks: [{ agent: "scout", task: "test", model: "p/cheap" }], model: "q/cheap" },
		{ agent: "scout", task: "test", model: "cheap" },
	]) await assert.rejects(call("delegate", params), /disabled|exact provider/);
	checks++; console.log(`ok ${checks} - explicit top-level/task/suffix/fuzzy overrides rejected before spawn`);
	fs.writeFileSync(path.join(temp, "agents", "fixed.md"), "---\nname: fixed\nmodel: p/cheap:high\n---\nTest");
	await assert.rejects(call("delegate", { agent: "fixed", task: "test" }), /disabled/);
	await assert.rejects(call("consensus", { agent: "fixed", task: "test" }), /disabled/);
	await assert.rejects(call("consensus", { agent: "scout", task: "test", models: ["q/cheap", "p/cheap:high"] }), /disabled/);
	checks++; console.log(`ok ${checks} - profile and consensus overrides rejected`);
	saveDisabled(file, new Set(catalog.map((m) => `${m.provider}/${m.id}`)));
	await assert.rejects(call("delegate", { agent: "scout", task: "test" }), /No eligible/);
	await assert.rejects(call("consensus", { agent: "scout", task: "test" }), /No eligible/);
	await assert.rejects(call("delegate", { agent: "scout", task: "test" }, { ...ctx, modelRegistry: { ...ctx.modelRegistry, getAvailable: () => [] } }), /No eligible/);
	checks++; console.log(`ok ${checks} - all-disabled including parent fallback fails cleanly`);
	process.env.PI_DELEGATE_DEPTH = "1";
	extension(pi);
	await assert.rejects(call("delegate", { agent: "scout", task: "test", background: true, model: "p/cheap" }), /disabled/);
	delete process.env.PI_DELEGATE_DEPTH;
	extension(pi);
	checks++; console.log(`ok ${checks} - nested delegation reloads shared policy`);

	// A tiny RPC stand-in records launches; no real models or credentials are used.
	const fake = path.join(temp, "child.cjs");
	const log = path.join(temp, "launches.jsonl");
	fs.writeFileSync(fake, `const fs = require('node:fs');\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n');\nprocess.stdin.once('data', (data) => { console.log(JSON.stringify({type:'response',id:JSON.parse(data.toString().trim()).id,success:true})); console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Merged result\\nDISSENT NOTES:\\nNone.\\nCONSENSUS: REACHED'}]}})); console.log(JSON.stringify({type:'agent_settled'})); });\n`);
	const oldArgv = process.argv[1];
	process.argv[1] = fake;
	try {
		saveDisabled(file, new Set(["p/cheap", "p/large", "q/literal:high"]));
		await call("delegate", { agent: "scout", task: "test" });
		await call("consensus", { agent: "scout", task: "test", n: 3, models: ["q/cheap:high"] });
		const launches = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
		assert.equal(launches.length, 5); // one delegate, three solvers, one arbiter
		for (const args of launches) {
			assert.equal(args[args.indexOf("--provider") + 1], "q");
			assert.match(args[args.indexOf("--model") + 1], /^cheap(?::high)?$/);
		}
		for (const args of launches.slice(1)) assert.equal(args[args.indexOf("--model") + 1], "cheap:high");
		checks++; console.log(`ok ${checks} - tier filtering and consensus cycling/arbiter use only eligible models`);
		for (const agent of ["worker", "architect"]) {
			const result = await call("delegate", { agent, task: "test" });
			assert.equal(result.details.results[0].resolvedModel, "q/cheap");
		}
		const fallbackResult = await call("delegate", { agent: "scout", task: "test" }, {
			...ctx, model: catalog[2], modelRegistry: { ...ctx.modelRegistry, getAvailable: () => [] },
		});
		assert.equal(fallbackResult.details.results[0].resolvedModel, "q/cheap");
		const beforeArbiter = fs.readFileSync(log, "utf8").trim().split("\n").length;
		const changed = await tools.get("consensus").execute("test", { agent: "scout", task: "test", n: 2 }, undefined,
			(update) => { if (update.content[0].text.startsWith("Arbiter:")) saveDisabled(file, new Set(["q/cheap"])); }, ctx);
		assert.equal(changed.isError, true);
		assert.match(changed.content[0].text, /disabled/);
		assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, beforeArbiter + 2);
		checks++; console.log(`ok ${checks} - standard/heavy tiers, enabled fallback and pre-arbiter policy reload`);
		fs.writeFileSync(fake, `
			const emit = event => console.log(JSON.stringify(event));
			const ask = (method, extra = {}) => emit({ type: 'extension_ui_request', id: 'shared', method, title: method, ...extra });
			let task;
			require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
				const msg = JSON.parse(line);
				if (msg.type === 'prompt') {
					emit({ type: 'response', id: msg.id, success: true });
					task = msg.message.slice(6);
					if (task.startsWith('retain-')) {
						const fs = require('node:fs');
						const dir = process.argv[process.argv.indexOf('--session-dir') + 1];
						const file = dir + '/worker.jsonl';
						if (task === 'retain-first') fs.writeFileSync(file, 'original');
						const text = fs.readFileSync(file, 'utf8') + ':' + dir;
						for (const type of ['progress', 'discovery', 'blocker', 'progress']) {
							emit({ type: 'tool_execution_end', toolName: 'delegate_report', result: { details: { type, message: task } } });
						}
						emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
						return emit({ type: 'agent_settled' });
					}
					ask('notify');
					if (task.includes('consensus-test')) {
						task = task.startsWith('You are the arbiter') ? 'arbiter' : 'solver';
						return ask('input');
					}
					if (task === 'timeout') return ask('editor', { timeout: 100 });
					return ask(task, { options: ['A', 'B'] });
				}
				if (msg.type === 'steer') return emit({ type: 'response', id: msg.id, success: msg.message === task });
				if (msg.type !== 'extension_ui_response' || msg.id !== 'shared') process.exit(1);
				if (msg.value === 'B') return ask('input');
				const text = task + ':' + (msg.value ?? msg.confirmed ?? (msg.cancelled && 'cancelled'));
				emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } });
				emit({ type: 'agent_settled' });
			});`);
		const messages = [];
		let receive;
		pi.sendMessage = (msg, opts) => {
			assert.equal(opts.triggerTurn, true);
			if (receive) { receive(msg); receive = undefined; }
			else messages.push(msg);
		};
		const next = () => messages.shift() ?? new Promise(resolve => { receive = resolve; });
		const parse = text => JSON.parse(text.split('\n').at(-1));
		const reply = (requestId, answer) => call('delegate_reply', { requestId, ...answer });
		const watchdog = setTimeout(() => { throw new Error('Dialog test stalled'); }, 5000);
		const started = await call('delegate', { agent: 'scout', task: 'select' });
		const first = parse(started.content[0].text);
		assert.equal(first.method, 'select');
		await assert.rejects(reply(first.requestId, { value: 'bad' }), /exact option/);
		await reply(first.requestId, { value: 'B' });
		const second = parse((await next()).content);
		assert.equal(second.method, 'input');
		await assert.rejects(reply(first.requestId, { value: 'A' }), /expired/);
		await reply(second.requestId, { value: 'answer' });
		assert.match((await next()).content, /select:answer/);
		checks++; console.log(`ok ${checks} - foreground release, selection validation, follow-up input and stale reply`);
		await call('delegate', { background: true, tasks: ['confirm', 'editor'].map(task => ({ agent: 'scout', task })) });
		const requests = [parse((await next()).content), parse((await next()).content)];
		await reply(requests.find(req => req.method === 'editor').requestId, { cancelled: true });
		const early = await next();
		assert.equal(early.details.background.status, 'running');
		assert.equal(early.details.results.length, 1);
		assert.match(early.details.results[0].childId, /:2$/);
		assert.match(early.content, /editor:cancelled/);
		await reply(requests.find(req => req.method === 'confirm').requestId, { confirmed: false });
		const completion = await next();
		assert.equal(completion.details.background.status, 'completed');
		assert.match(completion.content, /confirm:false/);
		assert.doesNotMatch(completion.content, /editor:cancelled/);
		checks++; console.log(`ok ${checks} - each background child reports once without waiting for siblings`);
		checks++; console.log(`ok ${checks} - concurrent children reuse RPC IDs without crossing replies`);
		const timed = await call('delegate', { agent: 'scout', task: 'timeout' });
		assert.match((await next()).content, /timeout:cancelled/);
		await assert.rejects(reply(parse(timed.content[0].text).requestId, { value: 'late' }), /expired/);
		checks++; console.log(`ok ${checks} - timeout cancels an unanswered child dialog`);
		const consensus = await call('consensus', { agent: 'scout', task: 'consensus-test', n: 2 });
		await reply(parse(consensus.content[0].text).requestId, { value: 'one' });
		await reply(parse((await next()).content).requestId, { value: 'two' });
		await reply(parse((await next()).content).requestId, { value: 'merged' });
		assert.match((await next()).content, /arbiter:merged/);
		checks++; console.log(`ok ${checks} - consensus solvers and arbiter resume after replies`);
		const worker = (name, task = 'input') => ({ name, task, agent: 'scout' });
		for (const names of [['api', 'api'], [''], ['bad:name']]) {
			const invalid = await call('delegate', { background: true, tasks: names.map(name => worker(name)) });
			assert.equal(invalid.isError, true);
		}
		const full = await call('delegate', { background: true, tasks: [
			worker('api', 'confirm'), worker('storage'), worker('tests'), worker('review'),
		] });
		const jobId = full.details.background.id;
		const held = [];
		for (let i = 0; i < 4; i++) held.push(parse((await next()).content));
		const steer = (jobId, childId, message) => call('delegate_message', { jobId, childId, message });
		assert.match(full.content[0].text, /storage/);
		assert.ok(!(await steer(jobId, 'api', 'confirm')).isError);
		assert.ok(!(await steer(jobId, full.details.results[1].childId, 'input')).isError);
		for (const tool of ['delegate', 'consensus']) {
			const controller = new AbortController();
			const pending = tools.get(tool).execute('test', { agent: 'scout', task: 'input' }, controller.signal, undefined, ctx);
			controller.abort();
			const cancelled = await pending;
			assert.equal(cancelled.isError, true);
			if (tool === 'delegate') assert.equal(cancelled.details.results[0].stopReason, 'aborted');
		}
		checks++; console.log(`ok ${checks} - queued foreground and consensus calls cancel while all slots are busy`);
		const queued = await call('delegate', { background: true, tasks: [worker('api')] });
		const queuedId = queued.details.background.id;
		assert.equal((await steer(queuedId, 'api', 'input')).isError, true);
		assert.ok(!(await call('delegate_terminate', { jobId, childId: 'api' })).isError);
		const stopped = await next();
		assert.equal(stopped.details.results[0].name, 'api');
		assert.equal(stopped.details.results[0].stopReason, 'aborted');
		const admitted = parse((await next()).content);
		assert.ok(!(await steer(queuedId, 'api', 'input')).isError);
		await reply(admitted.requestId, { value: 'ready' });
		assert.equal((await next()).details.background.id, queuedId);
		assert.equal(stopped.details.background.status, 'running');
		let finished = 1;
		for (const req of held.filter(req => req.method === 'input')) {
			await reply(req.requestId, { value: 'done' });
			const sibling = await next();
			assert.equal(sibling.details.background.id, jobId);
			assert.equal(sibling.details.background.status, ++finished === 4 ? 'failed' : 'running');
		}
		checks++; console.log(`ok ${checks} - successful siblings do not hide an earlier worker failure`);
		checks++; console.log(`ok ${checks} - named steering, termination, validation and shared slots across jobs`);
		await assert.rejects(call('delegate', { agent: 'scout', task: 'test', retain: true }), /background/);
		await assert.rejects(call('delegate_resume', { jobId: queuedId, childId: 'api', task: 'test' }), /not available/);
		const realTimeout = globalThis.setTimeout;
		let expire;
		globalThis.setTimeout = (fn, delay, ...args) => {
			if (delay === 900000) expire = fn;
			return realTimeout(fn, delay, ...args);
		};
		try {
			const retained = await call('delegate', { background: true, retain: true, tasks: [worker('api', 'retain-first')] });
			const follow = { jobId: retained.details.background.id, childId: 'api', task: 'retain-next' };
			const receiveRun = async () => {
				for (const type of ['discovery', 'blocker']) {
					const event = await next();
					assert.equal(event.customType, 'delegate-report');
					assert.equal(event.details.report.type, type);
					assert.equal(event.details.jobId, follow.jobId);
				}
				const done = await next();
				assert.equal(done.customType, 'delegate-background');
				assert.equal(done.details.results[0].report.type, 'progress');
				assert.ok(done.details.results[0].resumableUntil > Date.now());
				assert.match(done.content, /original:/);
				return done.content.split('original:')[1];
			};
			const dir = await receiveRun();
			await call('delegate_resume', follow);
			await assert.rejects(call('delegate_resume', follow), /not available/);
			assert.equal(await receiveRun(), dir);
			expire();
			assert.ok(!fs.existsSync(dir));
			await assert.rejects(call('delegate_resume', follow), /not available/);
			checks++; console.log(`ok ${checks} - retained context, duplicate resume rejection and idle cleanup`);
			checks++; console.log(`ok ${checks} - discovery and blocker trigger turns, progress only updates details`);
		} finally { globalThis.setTimeout = realTimeout; }
		clearTimeout(watchdog);
	} finally { process.argv[1] = oldArgv; }

	initTheme();
	const theme = { fg: (_color, text) => text };
	let selected = "pending";
	const initial = new Set(["gone/old"]);
	const picker = modelPicker({ requestRender() {} }, theme, catalog, initial, (value) => { selected = value; });
	picker.handleInput("large");
	picker.handleInput(" ");
	picker.handleInput("\u0013");
	assert.ok(selected.has("p/large"));
	assert.ok(selected.has("gone/old"));
	assert.deepEqual([...initial], ["gone/old"]);
	const cancel = modelPicker({ requestRender() {} }, theme, catalog, initial, (value) => { selected = value; });
	cancel.handleInput(" "); cancel.handleInput("\u001b");
	assert.equal(selected, undefined);
	for (const width of [10, 40, 100]) assert.ok(picker.render(width).length > 0);
	checks++; console.log(`ok ${checks} - searchable checkbox, save, cancel, narrow render and absent-ID retention`);
	const before = fs.readFileSync(file, "utf8");
	await commands.get("delegate:models").handler("", { ...ctx, mode: "tui", ui: { custom: async () => undefined, notify() {} } });
	assert.equal(fs.readFileSync(file, "utf8"), before);
	checks++; console.log(`ok ${checks} - cancelled command never writes preferences`);
	console.log(`${checks} checks passed`);
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
