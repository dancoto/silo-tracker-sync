# Stage 1: Build the Angular frontend
FROM node:24-alpine AS frontend-builder
WORKDIR /usr/src/frontend
COPY --from=oven/bun:1-alpine /usr/local/bin/bun /usr/local/bin/bun
COPY frontend/package.json frontend/bun.lock ./
RUN bun install --frozen-lockfile
COPY frontend/ ./
RUN bun run build

# Stage 2: Production runtime
FROM oven/bun:1-alpine

# Install timezone data
RUN apk add --no-cache tzdata

# Create /config subdirectories and app directory with proper permissions for the bun user
RUN mkdir -p /config/cache /config/data /usr/src/app && chown -R bun:bun /config /usr/src/app

# Set working directory inside the container
WORKDIR /usr/src/app

# Copy package files and lockfile first to leverage Docker build cache
COPY --chown=bun:bun package.json bun.lock ./

# Install dependencies
RUN bun install --frozen-lockfile

# Copy the rest of the application source code
COPY --chown=bun:bun . .

# Copy built frontend assets from builder stage into public directory
COPY --from=frontend-builder --chown=bun:bun /usr/src/public ./public

# Use non-root user for security
USER bun

# Expose web UI & webhook port
EXPOSE 3000

# Container healthcheck
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:3000/ || exit 1

# Final command to start the application
CMD [ "bun", "index.ts" ]
