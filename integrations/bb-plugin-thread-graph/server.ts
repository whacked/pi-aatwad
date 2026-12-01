import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { graphRpc } from "./graph-data.ts";
import { readSnapshot } from "./controller-client.ts";

export default async function plugin(bb: BbPluginApi) {
	bb.rpc.register(graphRpc, {
		snapshot: (_input, context) => readSnapshot(undefined, context.experimental_signal),
	});
	bb.onDispose(() => bb.log.info("disposed"));
}
