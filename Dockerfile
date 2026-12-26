FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg ca-certificates libsndfile1 \
    && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/demucs
ENV PATH="/opt/demucs/bin:$PATH" DEMUCS_PYTHON=/opt/demucs/bin/python \
    HOST=0.0.0.0 TORCH_HOME=/opt/torch-cache OMP_NUM_THREADS=2
RUN pip install --no-cache-dir 'numpy<2' \
    && pip install --no-cache-dir 'torch==2.0.1+cpu' 'torchaudio==2.0.2+cpu' --extra-index-url https://download.pytorch.org/whl/cpu \
    && pip install --no-cache-dir 'numpy<2' 'demucs==4.0.1'
RUN python -c "from demucs.pretrained import get_model; get_model('htdemucs')"

WORKDIR /app
COPY package.json server.mjs auth-store.mjs content-store.mjs content.mjs supabase-client.mjs vocal-service.mjs vocal-worker.js media-store.mjs ./
COPY index-patroneditlo-guncel.html login.html admin.html admin-login.html site-content.json patroneditlo-logo.svg ./
COPY fonts/ ./fonts/
EXPOSE 10000
CMD ["npm", "start"]
