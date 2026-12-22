
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // API de vérification
    if (url.pathname === "/api/health") {
      return Response.json({
        success: true,
        application: "RAPIDOFLY",
        backend: "Cloudflare Workers",
        status: "online"
      });
    }

    // Interface web
    return env.ASSETS.fetch(request);
  }
};
