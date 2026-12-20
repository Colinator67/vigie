# Trancheur de Vigie : OrcaSlicer 2.4.2 (CLI, sans écran) + petit service web (port 8792).
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 PYTHONUNBUFFERED=1 TZ=Europe/Paris
RUN apt-get update && apt-get install -y --no-install-recommends \
      libgtk-3-0t64 libwebkit2gtk-4.1-0 libgl1 libglu1-mesa libegl1 libopengl0 libglx0 \
      libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 libsecret-1-0 libmspack0t64 libsoup-3.0-0 \
      libwayland-client0 libwayland-egl1 libwayland-server0 libxkbcommon0 libsm6 libice6 libdbus-1-3 \
      libfontconfig1 libexpat1 tzdata ca-certificates \
      python3 python3-fastapi python3-uvicorn python3-multipart python3-httpx python3-numpy python3-pip \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir --break-system-packages cascadio==0.1.1 trimesh
WORKDIR /opt/trancheur
COPY app ./app
ENV ORCA_EXE=/opt/orca/bin/orca-slicer ORCA_RESOURCES=/opt/orca/resources ORCA_DATADIR=/data/orca-config ORCA_WORKDIR=/data
CMD ["python3", "-m", "uvicorn", "app.service:app", "--host", "0.0.0.0", "--port", "8792"]
