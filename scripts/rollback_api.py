"""Run from cPanel Python Selector to switch routing back without a Git reset."""
from deploy_api import rollback

if __name__ == "__main__":
    rollback()
