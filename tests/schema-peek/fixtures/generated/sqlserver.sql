USE [Shop]
GO
/****** Object:  Table [dbo].[Customers]    Script Date: 6/1/2024 12:00:00 PM ******/
SET ANSI_NULLS ON
GO
SET QUOTED_IDENTIFIER ON
GO
CREATE TABLE [dbo].[Customers](
	[Id] [int] IDENTITY(1,1) NOT NULL,
	[Email] [nvarchar](320) NOT NULL,
	[Weird]]Name] [nvarchar](max) NULL,
	[Created] [datetime2](7) NOT NULL,
	[Total]  AS ([Id]*(2)) PERSISTED,
	[Ssn] [char](11) MASKED WITH (FUNCTION = 'partial(0,"MSSQL_MASK_CANARY",4)') NULL,
 CONSTRAINT [PK_Customers] PRIMARY KEY CLUSTERED 
(
	[Id] ASC
)WITH (PAD_INDEX = OFF, STATISTICS_NORECOMPUTE = OFF, IGNORE_DUP_KEY = OFF) ON [PRIMARY],
 CONSTRAINT [UQ_Customers_Email] UNIQUE NONCLUSTERED 
(
	[Email] ASC
)WITH (PAD_INDEX = OFF) ON [PRIMARY]
) ON [PRIMARY] TEXTIMAGE_ON [PRIMARY]
GO
/****** Object:  Table [sales].[Orders]    Script Date: 6/1/2024 12:00:00 PM ******/
CREATE TABLE [sales].[Orders](
	[OrderId] [bigint] NOT NULL,
	[CustomerId] [int] NOT NULL,
	[Status] [varchar](20) NOT NULL,
	[Placed] [datetime] NULL
) ON [PRIMARY]
GO
CREATE NONCLUSTERED INDEX [IX_Orders_Customer] ON [sales].[Orders]
(
	[CustomerId] ASC,
	[Placed] DESC
)
INCLUDE([Status]) WHERE ([Status]<>'MSSQL_INDEX_CANARY') WITH (PAD_INDEX = OFF) ON [PRIMARY]
GO
ALTER TABLE [dbo].[Customers] ADD  DEFAULT (sysdatetime()) FOR [Created]
GO
ALTER TABLE [sales].[Orders] ADD  CONSTRAINT [DF_Orders_Status]  DEFAULT ('MSSQL_DEFAULT_CANARY') FOR [Status]
GO
ALTER TABLE [sales].[Orders] ADD CONSTRAINT [PK_Orders] PRIMARY KEY ([OrderId])
GO
ALTER TABLE [sales].[Orders]  WITH CHECK ADD  CONSTRAINT [FK_Orders_Customers] FOREIGN KEY([CustomerId])
REFERENCES [dbo].[Customers] ([Id])
GO
ALTER TABLE [sales].[Orders] CHECK CONSTRAINT [FK_Orders_Customers]
GO
ALTER TABLE [sales].[Orders]  WITH CHECK ADD  CONSTRAINT [CK_Orders_Status] CHECK  (([Status]='MSSQL_CHECK_CANARY'))
GO
CREATE PROCEDURE [dbo].[AddCustomer] @Email nvarchar(320)
AS
BEGIN
	SET NOCOUNT ON;
	INSERT INTO [dbo].[Customers] ([Email], [Created]) VALUES (@Email, 'MSSQL_PROC_CANARY');
	SELECT CASE WHEN 1 = 1 THEN 1 ELSE 0 END;
END
GO
CREATE VIEW [sales].[RecentOrders] AS
SELECT TOP (100) o.[OrderId], o.[Status] AS [OrderStatus], c.Email
FROM [sales].[Orders] o JOIN [dbo].[Customers] c ON c.[Id] = o.[CustomerId]
GO
INSERT [dbo].[Customers] ([Email], [Created]) VALUES (N'mssql_insert_canary@example.com', CAST(N'2024-01-01' AS DateTime2))
INSERT [dbo].[Customers] ([Email], [Created]) VALUES (N'MSSQL_INSERT_CANARY_2', CAST(N'2024-01-02' AS DateTime2))
CREATE TABLE dbo.Audit (Id int NOT NULL PRIMARY KEY, Msg nvarchar(200))
CREATE TABLE dbo.Later (Id int)
GO
