FROM postgres:15-bookworm@sha256:17a05028ab7b8bd7b73f30147d0600f91adfd54dd0e449c7e3b267645c03fb89
COPY ./docker-init/*.sql /docker-entrypoint-initdb.d/
RUN chmod a+r /docker-entrypoint-initdb.d/*
