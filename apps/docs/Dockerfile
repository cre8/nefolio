# The website of `docs/`, once `pnpm build` created it. Only has files, so it needs no emulation for another processor.
# See "Documentation" in docs/architecture.md
FROM docker.io/nginxinc/nginx-unprivileged:stable-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY build /usr/share/nginx/html
EXPOSE 8080
