FROM postgres:18.7-alpine3.24
COPY --chmod=0755 10-roles.sh /docker-entrypoint-initdb.d/10-roles.sh
# Run as the image's postgres user (uid 70) instead of root; its data folder
# on the encrypted volume is owned by uid 70 (deploy/luks/create-volume.sh).
USER postgres
