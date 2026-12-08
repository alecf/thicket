from shop.orders import Order


class Customer:
    def __init__(self, name: str) -> None:
        self.name = name

    def place(self, lines) -> Order:
        return Order(self, lines)
