FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY *.py config.yaml ./
# heartbeat is written after every successful 4h cycle; older than 5h = unhealthy
HEALTHCHECK --interval=30m CMD python -c "import os,time,sys; sys.exit(time.time()-os.path.getmtime('/app/state/heartbeat')>18000)"
CMD ["python", "-u", "bot.py"]
