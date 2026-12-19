import os
import time


listen = ["default"]


def generate_background_video(prompt: str, match_id: str):
    """
    Simulates video generation using Vertex AI (or mock).
    In a real app, this would call Google Vertex AI (Imagen/Veo).
    """
    print(f"Starting video generation for match {match_id} with prompt: {prompt}")
    time.sleep(1)
    video_url = "https://www.w3schools.com/html/mov_bbb.mp4"
    print(f"Video generated: {video_url}")
    return video_url


if __name__ == "__main__":
    from redis import Redis
    from rq import Worker, Queue

    redis_url = os.getenv("REDIS_URL", "redis://localhost:6379")
    conn = Redis.from_url(redis_url)
    worker = Worker(list(map(Queue, listen)), connection=conn)
    worker.work()
