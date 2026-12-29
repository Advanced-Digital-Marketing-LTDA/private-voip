FROM postgres:18.7-alpine3.24
# The image starts as the postgres user, so it never needs gosu, which is built with an outdated Go.
RUN rm /usr/local/bin/gosu
COPY --chmod=0755 10-roles.sh /docker-entrypoint-initdb.d/10-roles.sh
# Run as the image's postgres user (uid 70) instead of root; its data folder
# on the encrypted volume is owned by uid 70 (deploy/luks/create-volume.sh).
USER postgres
