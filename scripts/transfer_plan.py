"""Bind a frozen list of external search hits before standalone 115 transfers.

This module does no searching or networking. Supply normalized links from a
user-configured source and retain the same snapshot from review through transfer.
"""

from hashlib import sha1
from typing import Any, Callable, Dict, List, Optional


class BoundTransferUrl(str):
    def __new__(cls, url: str, *, snapshot_id: str, link_index: int, title: str, link_type: str):
        obj = str.__new__(cls, url)
        obj.snapshot_id = snapshot_id
        obj.link_index = link_index
        obj.title = title
        obj.link_type = link_type
        return obj


class TransferPlan:
    def __init__(self, *, snapshot_id: str, keyword: Optional[str], urls: List[BoundTransferUrl], owner: Optional[Any] = None):
        self.snapshot_id = snapshot_id
        self.keyword = keyword
        self._urls = tuple(urls)
        self._owner = owner

    def __len__(self):
        return len(self._urls)

    def __getitem__(self, key):
        if isinstance(key, slice):
            raise ValueError("Slicing is not allowed on TransferPlan.")
        return self._urls[key]

    def to_urls(self) -> List[BoundTransferUrl]:
        return list(self._urls)

    def release(self) -> None:
        if self._owner is not None:
            self._owner._release_transfer_plan(self)


class LinkCollection:
    def __init__(self, items: List[Dict[str, Any]]):
        self._items = tuple(dict(item) for item in items)

    def __len__(self):
        return len(self._items)

    def __iter__(self):
        raise ValueError("Direct iteration is not allowed. Use links.each(callback).")

    def __getitem__(self, key):
        if isinstance(key, slice):
            raise ValueError("Slicing is not allowed. You must process all links.")
        return dict(self._items[key])

    def each(self, callback: Callable[[int, Dict[str, Any]], None]) -> None:
        for index, item in enumerate(self._items):
            callback(index, dict(item))


class LinkSnapshot:
    def __init__(self, items: List[Dict[str, Any]], owner: Optional[Any] = None):
        self._items = tuple(dict(item) for item in items)
        self.snapshot_id = sha1("\n".join(
            "|".join(str(item.get(field, "")) for field in ("type", "title", "url"))
            for item in self._items
        ).encode("utf-8")).hexdigest()[:12]
        self._owner = owner

    def __len__(self):
        return len(self._items)

    def __getitem__(self, key):
        if isinstance(key, slice):
            raise ValueError("Slicing is not allowed on LinkSnapshot.")
        return dict(self._items[key])

    def bind_indices(self, indices: List[int]) -> List[BoundTransferUrl]:
        if not isinstance(indices, list) or any(not isinstance(i, int) for i in indices):
            raise TypeError("indices must be a list[int]")
        urls = []
        for index in indices:
            if index < 0 or index >= len(self._items):
                raise IndexError(f"link index out of range: {index}")
            item = self._items[index]
            urls.append(BoundTransferUrl(
                str(item.get("url", "")), snapshot_id=self.snapshot_id, link_index=index,
                title=str(item.get("title", "")), link_type=str(item.get("type", "")),
            ))
        return urls

    def create_transfer_plan(self, indices: List[int], *, keyword: Optional[str] = None) -> TransferPlan:
        plan = TransferPlan(snapshot_id=self.snapshot_id, keyword=keyword,
                            urls=self.bind_indices(indices), owner=self._owner)
        if self._owner is not None:
            self._owner._activate_transfer_plan(plan)
        return plan
