FROM node:22-slim

# g++ for compiling user code
# gcc/libstdc++ are needed because server.js links user programs with -static
RUN apt-get update \
    && apt-get install -y --no-install-recommends g++ gcc libstdc++-12-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY public ./public

EXPOSE 3000
ENV HOST=0.0.0.0
ENV PORT=3000

CMD ["node", "server.js"]
