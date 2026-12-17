FROM node:22-slim

# Install official native C++ Stockfish binary for maximum speed on cloud hosts
RUN apt-get update \
    && apt-get install -y --no-install-recommends stockfish \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./

ENV PORT=3000
ENV STOCKFISH_PATH=/usr/games/stockfish
ENV STOCKFISH_THREADS=2
ENV STOCKFISH_HASH=128

EXPOSE 3000
CMD ["node", "server.js"]
