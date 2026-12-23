FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    ca-certificates \
  && pip3 install --no-cache-dir --break-system-packages -U "yt-dlp[default]" onnxruntime pillow numpy edge-tts gTTS \
  && mkdir -p /app/models \
  && curl -fsSL https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx -o /app/models/u2netp.onnx \
  && yt-dlp --version \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json hub.mjs ./
COPY bots ./bots
COPY workers ./workers
COPY assets ./assets

ENV PORT=10000
ENV U2NETP_MODEL=/app/models/u2netp.onnx

RUN node --check hub.mjs \
  && for f in bots/*.mjs; do node --check "$f"; done \
  && python3 -m py_compile workers/bg_worker.py workers/tts_worker.py \
  && python3 workers/bg_worker.py sticker_bg_outline assets/sticker_avatar.png /tmp/test.webp \
  && rm -f /tmp/test.webp

EXPOSE 10000

CMD ["node", "hub.mjs"]
