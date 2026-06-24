FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONIOENCODING=utf-8 \
    PIP_NO_CACHE_DIR=1 \
    TF_CPP_MIN_LOG_LEVEL=3 \
    PORT=7860

RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
        libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt .
RUN pip install --upgrade pip && pip install -r requirements.txt

COPY . .

RUN mkdir -p /app/feedback && chmod -R 777 /app/feedback && \
    touch /app/feedback.csv && chmod 666 /app/feedback.csv

EXPOSE 7860

CMD ["gunicorn", "--preload", "--workers", "1", "--threads", "4", \
     "--timeout", "180", "--bind", "0.0.0.0:7860", "app:app"]
