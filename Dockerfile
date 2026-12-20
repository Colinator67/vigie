FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 VIGIE_DATA=/data TZ=Europe/Paris
RUN apt-get update && apt-get install -y --no-install-recommends tzdata \
      tesseract-ocr tesseract-ocr-fra tesseract-ocr-eng libzbar0 iproute2 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/vigie
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app

VOLUME /data
CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "80", "--proxy-headers"]
