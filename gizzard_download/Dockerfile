FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1
RUN pip install --no-cache-dir mutagen==1.47.0
COPY download.py /app/download.py
CMD ["python", "/app/download.py"]
