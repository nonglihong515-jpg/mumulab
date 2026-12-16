FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=7860 SQLITE_PATH=/data/quota.sqlite
RUN mkdir -p /data && chown node:node /data
COPY server.mjs render.mjs ./
COPY public/index.html ./public/index.html
COPY drizzle/0000_render_quota.sql ./drizzle/0000_render_quota.sql
USER node
EXPOSE 7860
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.mjs"]
