FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1
RUN pip install --no-cache-dir free-bandcamp-downloader==0.5.1
COPY download.py /app/download.py
CMD ["python", "/app/download.py"]
