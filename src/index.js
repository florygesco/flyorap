
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      let database = false;
      let storage = false;

      try {
        await env.DB.prepare("SELECT 1").first();
        database = true;
      } catch (error) {
        database = false;
      }

      try {
        await env.FILES.list({ limit: 1 });
        storage = true;
      } catch (error) {
        storage = false;
      }

      return Response.json({
        success: database && storage,
        application: "RAPIDOFLY",
        backend: "Cloudflare Workers",
        database,
        storage
      });
    }

    return env.ASSETS.fetch(request);
  }
};
