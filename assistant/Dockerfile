# Assistant de Vigie : pont Node (port 8791) + CLI Claude Code, connectée au compte Claude de l'utilisateur.
FROM node:22-slim
ENV TZ=Europe/Paris NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata git \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g @anthropic-ai/claude-code && npm cache clean --force
WORKDIR /opt/assistant
COPY *.mjs ./
CMD ["node", "pont.mjs"]
