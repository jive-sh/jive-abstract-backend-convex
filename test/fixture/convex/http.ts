import { httpRouter } from "convex/server";
import { HEALTH_PATH } from "../client-exports";
import { httpAction } from "./_generated/server";

const http = httpRouter();
http.route({
  path: HEALTH_PATH,
  method: "GET",
  handler: httpAction(async () => new Response("ok")),
});
export default http;
