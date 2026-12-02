import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { graphRpc } from "./graph-data.ts";
import { readSnapshot } from "./controller-client.ts";
import { browserRpc } from "./team-browser-data.ts";
import { createTeamBrowser } from "./team-browser-client.ts";

export default async function plugin(bb: BbPluginApi) {
	const browser = createTeamBrowser();
	bb.rpc.register(browserRpc, {
		runs: (_input, context) => browser.runs(context.experimental_signal),
		select: (id, context) => browser.select(id, context.experimental_signal),
		view: (query, context) => browser.view(query, context.experimental_signal),
		clear: () => browser.clear(),
	});
	bb.rpc.register(graphRpc, {
		snapshot: (_input, context) => readSnapshot(undefined, context.experimental_signal),
	});
	bb.onDispose(() => { browser.clear(); bb.log.info("disposed"); });
}
