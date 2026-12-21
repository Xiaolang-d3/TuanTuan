from fastapi import APIRouter

from . import authentication, attachments, chat, conversations, home, library, memory, model, qq_login, speech, system, weixin

router = APIRouter()
from . import admin, extensions
router.include_router(admin.router)
router.include_router(extensions.router)
from . import artifacts, creation_records, final_works, global_search, jobs, model_selection, presentations, projects, studio_generate, studio_library, task_center, video_studio, works
router.include_router(creation_records.router)
router.include_router(global_search.router)
router.include_router(projects.router)
router.include_router(studio_generate.router)
router.include_router(studio_library.router)
router.include_router(video_studio.router)
router.include_router(jobs.router)
router.include_router(task_center.router)
router.include_router(artifacts.router)
router.include_router(final_works.router)
router.include_router(works.router)
router.include_router(presentations.router)
router.include_router(model_selection.router)
for module in (authentication, attachments, chat, conversations, home, library, memory, model, qq_login, speech, system, weixin):
    router.include_router(module.router)

__all__ = ["router"]
