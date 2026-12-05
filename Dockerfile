FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir 'yt-dlp[default]==2026.11.23'

WORKDIR /app
COPY server.mjs ./
COPY public ./public
ENV HOST=0.0.0.0 YTDLP=/opt/yt-dlp/bin/yt-dlp
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
