ARG BASE_IMAGE
FROM ${BASE_IMAGE}
RUN pip install --no-cache-dir websockets==15.0.1
COPY live.py /app/live.py
CMD ["python", "/app/live.py"]
